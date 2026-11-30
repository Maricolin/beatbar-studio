"""Generate synthetic browser-test media without using private or licensed content."""
from __future__ import annotations

import array
import math
import subprocess
import wave
from pathlib import Path

import imageio_ffmpeg
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = ROOT / "artifacts"
ARTIFACTS.mkdir(exist_ok=True)
RATE = 22050
DURATION = 8
samples = array.array("h")
for n in range(RATE * DURATION):
    phase = n / RATE - 0.25
    offset = phase % 0.5
    amplitude = 22000 * (1 - offset / 0.035) if phase >= 0 and offset < 0.035 else 0
    samples.append(int(amplitude * math.sin(2 * math.pi * 1000 * offset)))
if __import__("sys").byteorder != "little":
    samples.byteswap()
audio = ROOT / "beatbar-sample-clicks.wav"
with wave.open(str(audio), "wb") as output:
    output.setnchannels(1)
    output.setsampwidth(2)
    output.setframerate(RATE)
    output.writeframes(samples.tobytes())
video = ARTIFACTS / "sample-120bpm.mp4"
subprocess.run([
    imageio_ffmpeg.get_ffmpeg_exe(), "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", f"testsrc2=size=1280x720:rate=30:duration={DURATION}",
    "-i", str(audio), "-map", "0:v:0", "-map", "1:a:0", "-t", str(DURATION),
    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest", "-y", str(video)
], check=True, timeout=90)
spectrum_dir = ARTIFACTS / "spectrum-fixtures"
spectrum_dir.mkdir(exist_ok=True)
times = np.arange(RATE * 4) / RATE
signal = np.zeros(times.size, dtype=np.float64)
for start, end, frequency, amplitude in [(0, .8, 110, .08), (.8, 1.6, 110, .5), (1.6, 2.4, 3000, .5)]:
    selected = (times >= start) & (times < end)
    signal[selected] = amplitude * np.sin(2 * np.pi * frequency * times[selected])
with wave.open(str(spectrum_dir / "tone-shift.wav"), "wb") as output:
    output.setnchannels(1)
    output.setsampwidth(2)
    output.setframerate(RATE)
    output.writeframes(np.round(signal * 32767).astype("<i2").tobytes())
subprocess.run([
    imageio_ffmpeg.get_ffmpeg_exe(), "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x182332:s=640x360:r=24:d=1", "-an",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", str(spectrum_dir / "no-audio.mp4")
], check=True, timeout=30)
print("Generated 8-second 120 BPM fixtures and 4-second low/high/silent spectrum fixtures.")
