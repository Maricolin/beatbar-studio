"""Deterministic, seekable audio spectra shared by preview and export."""
from __future__ import annotations

import base64
import math
import os
import threading
import uuid
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageColor, ImageDraw, ImageFilter

VERSION = 1
RATE = 22_050
FPS = 30
BANDS = 64
FFT_SIZE = 2048
MIN_HZ = 40
MAX_HZ = RATE / 2
SPECTRUM_TYPES = {"spectrum-bars", "spectrum-ring"}


@dataclass
class SpectrumData:
    duration: float
    values: np.ndarray

    def payload(self) -> dict[str, Any]:
        return {"version": VERSION, "fps": FPS, "bands": BANDS,
                "frameCount": len(self.values), "duration": self.duration,
                "minHz": MIN_HZ, "maxHz": MAX_HZ, "encoding": "u8-base64",
                "data": base64.b64encode(self.values.tobytes()).decode("ascii")}


def _check_cancel(cancel: threading.Event) -> None:
    if cancel.is_set():
        raise RuntimeError("Cancelled")


def compute_spectrum(signal: np.ndarray, duration: float, cancel: threading.Event, progress=None) -> SpectrumData:
    if not math.isfinite(duration) or not 0 < duration <= 1200:
        raise ValueError("频谱素材时长必须在 0 到 20 分钟之间。")
    _check_cancel(cancel)
    signal = np.nan_to_num(np.asarray(signal, dtype=np.float32).reshape(-1), nan=0, posinf=0, neginf=0)
    if not signal.size:
        raise ValueError("素材中没有可解码的音频采样。")
    count = math.ceil(duration * FPS) + 1
    values = np.empty((count, BANDS), dtype=np.uint8)
    window = np.hanning(FFT_SIZE).astype(np.float32)
    normalizer = 2.0 / float(window.sum())
    edges = np.geomspace(MIN_HZ, MAX_HZ, BANDS + 1)
    frequencies = np.fft.rfftfreq(FFT_SIZE, 1 / RATE)
    selections = []
    for index in range(BANDS):
        bins = np.flatnonzero((frequencies >= edges[index]) & (frequencies < edges[index + 1]))
        if not bins.size:
            bins = np.array([int(np.clip(round(math.sqrt(edges[index] * edges[index + 1]) * FFT_SIZE / RATE), 1, FFT_SIZE // 2))])
        selections.append(bins)
    previous = np.zeros(BANDS, dtype=np.float32)
    offsets = np.arange(FFT_SIZE) - FFT_SIZE // 2
    for start in range(0, count, 128):
        _check_cancel(cancel)
        stop = min(count, start + 128)
        centers = np.floor(np.arange(start, stop) * RATE / FPS + 0.5).astype(np.int64)
        indices = centers[:, None] + offsets
        valid = (indices >= 0) & (indices < signal.size)
        frames = np.zeros(indices.shape, dtype=np.float32)
        frames[valid] = signal[indices[valid]]
        magnitudes = np.abs(np.fft.rfft(frames * window, axis=1)) * normalizer
        peaks = np.stack([magnitudes[:, bins].max(axis=1) for bins in selections], axis=1)
        levels = np.clip((20 * np.log10(np.maximum(peaks, 1e-12)) + 72) / 66, 0, 1)
        for offset, current in enumerate(levels):
            previous = np.maximum(current, previous * 0.75)
            values[start + offset] = np.floor(previous * 255 + 0.5).astype(np.uint8)
        if progress:
            progress(15 + int(stop / count * 80), "计算音轨频谱")
    _check_cancel(cancel)
    return SpectrumData(duration, values)


def load_cache(path: Path, duration: float, signature: str) -> SpectrumData | None:
    count = math.ceil(duration * FPS) + 1
    try:
        if path.stat().st_size > count * BANDS + 8192:
            return None
        with zipfile.ZipFile(path) as archive:
            if sum(item.file_size for item in archive.infolist()) > count * BANDS + 8192:
                return None
        with np.load(path, allow_pickle=False) as cache:
            if int(cache["version"]) != VERSION or str(cache["signature"]) != signature or float(cache["duration"]) != duration:
                return None
            values = cache["values"]
            if values.dtype != np.uint8 or values.shape != (count, BANDS):
                return None
            return SpectrumData(duration, values.copy())
    except (OSError, ValueError, KeyError, EOFError, zipfile.BadZipFile):
        return None


def save_cache(path: Path, spectrum: SpectrumData, signature: str, cancel: threading.Event) -> None:
    _check_cancel(cancel)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    try:
        with temporary.open("wb") as stream:
            np.savez_compressed(stream, version=VERSION, signature=signature,
                                duration=spectrum.duration, values=spectrum.values)
        _check_cancel(cancel)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def levels_at(spectrum: SpectrumData | None, time: float, count: int = 32, gain: float = 1.5) -> np.ndarray:
    if count not in {16, 32, 64}:
        raise ValueError("频带数量必须为 16、32 或 64。")
    if spectrum is None:
        return np.zeros(count, dtype=np.float32)
    frame = min(spectrum.duration, max(0, time)) * FPS
    first = min(len(spectrum.values) - 1, math.floor(frame))
    second = min(len(spectrum.values) - 1, first + 1)
    mix = frame - first
    row = spectrum.values[first].astype(np.float32) * (1 - mix) + spectrum.values[second].astype(np.float32) * mix
    return np.clip(row.reshape(count, BANDS // count).max(axis=1) / 255 * gain, 0, 1)


def _rgb(color: str) -> tuple[int, int, int]:
    return ImageColor.getrgb(color)[:3]


def _color(style, index: int, level: float) -> tuple[int, int, int, int]:
    primary = _rgb(style.color)
    if style.colorMode == "alternate":
        color = _rgb(style.secondaryColor) if index % 2 else primary
    elif style.colorMode in {"strength", "loudness"}:
        first = _rgb(style.secondaryColor) if style.colorMode == "strength" else (16, 20, 24)
        amount = level if style.colorMode == "strength" else 0.2 + 0.8 * level
        color = tuple(math.floor(a * (1 - amount) + b * amount + 0.5) for a, b in zip(first, primary))
    else:
        color = primary
    return (*color, 255)


def _gradient(width, height, style, cy, half, radius, reach, cache):
    key = ("spectrum-gradient", width, height, style.trackType, cy, half, radius, reach, style.color, style.secondaryColor)
    if cache is not None and key in cache:
        return cache[key]
    if style.trackType == "spectrum-ring":
        y, x = np.ogrid[:height, :width]
        amount = np.clip((np.hypot(x - width / 2, y - cy) - radius) / reach, 0, 1).astype(np.float32)
    else:
        amount = np.broadcast_to(np.clip(np.abs(np.arange(height, dtype=np.float32) - cy) / half, 0, 1)[:, None], (height, width))
    primary = np.asarray(_rgb(style.color), dtype=np.float32)
    secondary = np.asarray(_rgb(style.secondaryColor), dtype=np.float32)
    pixels = np.floor(secondary + amount[:, :, None] * (primary - secondary) + 0.5).astype(np.uint8)
    image = Image.fromarray(pixels).convert("RGBA")
    if cache is not None:
        cache[key] = image
    return image


def render_spectrum(width: int, height: int, time: float, style, spectrum: SpectrumData | None, paint_cache=None) -> Image.Image:
    image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    energy = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(energy)
    levels = levels_at(spectrum, time, style.spectrumBands, style.spectrumGain)
    short = min(width, height)
    glow = getattr(style, "spectrumGlow", 0)
    gap = getattr(style, "spectrumGap", 0.3)
    rounded = getattr(style, "spectrumCap", "round") != "square"
    gradient = getattr(style, "spectrumFill", "solid") == "gradient"
    blur = max(0.5, short * 0.018) * glow
    margin = max(2, short * 0.04, blur * 3 + 2)
    radius, reach = short * 0.18, short * style.spectrumScale * 0.25
    line_width = max(1, round(math.tau * radius / len(levels) * 0.5 * (1 - gap) / 0.7))
    half = min(short * style.spectrumScale * 0.5, max(1, height / 2 - margin))
    extent = radius + reach + line_width / 2 + 1 if style.trackType == "spectrum-ring" else half
    cx = width / 2
    cy = min(height - margin - extent, max(margin + extent, height * style.position))
    bar_width = min(width * style.barWidth, max(1, width - 2 * margin))
    left = (width - bar_width) / 2
    cell = bar_width / len(levels)
    column = cell * (1 - gap)
    rotation = math.radians(getattr(style, "spectrumRotation", 0))
    for index, level in enumerate(levels):
        if level <= 0:
            continue
        color = (255, 255, 255, 255) if gradient else _color(style, index, float(level))
        if style.trackType == "spectrum-ring":
            angle = -math.pi / 2 + rotation + index * math.tau / len(levels)
            cosine, sine = math.cos(angle), math.sin(angle)
            start = (cx + cosine * radius, cy + sine * radius)
            end = (cx + cosine * (radius + float(level) * reach), cy + sine * (radius + float(level) * reach))
            draw.line((start, end), fill=color, width=line_width)
            if rounded:
                for x, y in (start, end):
                    cap = line_width / 2
                    draw.ellipse((x - cap, y - cap, x + cap, y + cap), fill=color)
        else:
            length = float(level) * half
            x = left + index * cell + cell * gap / 2
            draw.rounded_rectangle((x, cy - length, x + column, cy + length), radius=min(column / 2, 3, length) if rounded else 0, fill=color)
    mask = energy.getchannel("A")
    if gradient and mask.getbbox() is not None:
        energy = _gradient(width, height, style, cy, half, radius, reach, paint_cache).copy()
        energy.putalpha(mask)
    if glow > 0 and mask.getbbox() is not None:
        halo = Image.new("RGBA", (width, height), (*_rgb(style.color), 0))
        halo.putalpha(mask.filter(ImageFilter.GaussianBlur(blur)).point([math.floor(alpha * glow * 0.9 + 0.5) for alpha in range(256)]))
        image.alpha_composite(halo)
    if getattr(style, "spectrumBaseline", True):
        base = (*_rgb(style.barColor), 255)
        baseline = ImageDraw.Draw(image)
        if style.trackType == "spectrum-ring":
            baseline.ellipse((cx - radius, cy - radius, cx + radius, cy + radius), outline=base, width=max(1, round(short * 0.004)))
        else:
            baseline.line((left, cy, left + bar_width, cy), fill=base, width=1)
    image.alpha_composite(energy)
    return image
