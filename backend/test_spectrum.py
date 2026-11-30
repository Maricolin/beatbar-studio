from __future__ import annotations

import base64
import math
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from fastapi.testclient import TestClient
from pydantic import ValidationError

from backend import main
from backend.spectrum import (RATE, FPS, BANDS, SpectrumData, compute_spectrum,
                              levels_at, load_cache, render_spectrum, save_cache)


def tone(frequency, seconds=1, amplitude=0.5):
    return (amplitude * np.sin(np.arange(round(RATE * seconds)) * math.tau * frequency / RATE)).astype(np.float32)


class SpectrumTests(unittest.TestCase):
    def test_silence_stays_zero_and_payload_is_bounded(self):
        data = compute_spectrum(np.zeros(RATE * 2), 2, threading.Event())
        self.assertEqual(data.values.shape, (61, 64))
        self.assertEqual(data.values.dtype, np.uint8)
        self.assertFalse(data.values.any())
        payload = data.payload()
        self.assertEqual((payload['version'], payload['fps'], payload['bands']), (1, 30, 64))
        self.assertEqual(len(base64.b64decode(payload['data'])), 61 * 64)

    def test_actual_frequency_change_and_silence_are_visible(self):
        signal = np.concatenate([tone(110), tone(3000), np.zeros(RATE)])
        data = compute_spectrum(signal, 3, threading.Event())
        low = data.values[15]
        high = data.values[45]
        self.assertLess(int(low.argmax()), int(high.argmax()) - 20)
        self.assertGreater(int(low.max()), 100)
        self.assertGreater(int(high.max()), 100)
        self.assertEqual(int(data.values[-1].max()), 0)

    def test_lower_audio_amplitude_produces_lower_levels(self):
        quiet = compute_spectrum(tone(440, amplitude=0.005), 1, threading.Event())
        loud = compute_spectrum(tone(440, amplitude=0.5), 1, threading.Event())
        self.assertGreater(int(loud.values[15].max()), int(quiet.values[15].max()) + 100)

    def test_interpolation_grouping_gain_and_seek_are_deterministic(self):
        values = np.zeros((31, 64), dtype=np.uint8)
        values[1, 7] = 255
        data = SpectrumData(1, values)
        self.assertAlmostEqual(float(levels_at(data, 1 / 60, 16, 1)[1]), 0.5)
        self.assertEqual(float(levels_at(data, 1 / 30, 32, 4)[3]), 1)
        np.testing.assert_array_equal(levels_at(data, -2), levels_at(data, 0))
        np.testing.assert_array_equal(levels_at(data, 10), levels_at(data, 1))
        first = levels_at(data, 1 / 60)
        levels_at(data, 0.75)
        np.testing.assert_array_equal(first, levels_at(data, 1 / 60))
        with self.assertRaises(ValueError):
            levels_at(data, 0, 17)

    def test_cancellation_and_invalid_signal(self):
        cancelled = threading.Event()
        cancelled.set()
        with self.assertRaisesRegex(RuntimeError, 'Cancelled'):
            compute_spectrum(tone(440), 1, cancelled)
        cancelled.clear()
        with self.assertRaisesRegex(RuntimeError, 'Cancelled'):
            compute_spectrum(tone(440, 6), 6, cancelled, lambda *_: cancelled.set())
        for duration in [0, math.nan, 1201]:
            with self.assertRaises(ValueError):
                compute_spectrum(np.zeros(1), duration, threading.Event())
        with self.assertRaises(ValueError):
            compute_spectrum(np.zeros(0), 1, threading.Event())
        data = compute_spectrum(np.array([math.nan, math.inf, -math.inf], dtype=np.float32), 0.01, threading.Event())
        self.assertFalse(data.values.any())

    def test_cache_roundtrip_invalid_signature_and_corruption(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'cached.npz'
            data = compute_spectrum(tone(220), 1, threading.Event())
            save_cache(path, data, 'source-a', threading.Event())
            restored = load_cache(path, 1, 'source-a')
            np.testing.assert_array_equal(restored.values, data.values)
            self.assertIsNone(load_cache(path, 1, 'source-b'))
            self.assertIsNone(load_cache(path, 2, 'source-a'))
            path.write_bytes(b'broken cache')
            self.assertIsNone(load_cache(path, 1, 'source-a'))
            cancelled = threading.Event()
            cancelled.set()
            with self.assertRaisesRegex(RuntimeError, 'Cancelled'):
                save_cache(path, data, 'source-a', cancelled)
            self.assertFalse(list(Path(folder).glob('*.tmp')))

    def test_two_rgba_renderers_silence_energy_and_geometry(self):
        silent = SpectrumData(1, np.zeros((31, 64), dtype=np.uint8))
        active = SpectrumData(1, np.full((31, 64), 200, dtype=np.uint8))
        for kind in ['spectrum-bars', 'spectrum-ring']:
            for position in [0, 0.5, 1]:
                style = main.Style(trackType=kind, position=position, spectrumScale=0.9)
                quiet = render_spectrum(640, 360, 0.5, style, silent)
                frame = main._render_overlay(640, 360, [], 0.5, style, spectrum=active)
                self.assertEqual(frame.mode, 'RGBA')
                self.assertGreater(np.count_nonzero(np.asarray(frame)[:, :, 3]), np.count_nonzero(np.asarray(quiet)[:, :, 3]) * 2)
                self.assertEqual(frame.getpixel((0, 0))[3], 0)
                box = frame.getbbox()
                self.assertGreater(box[1], 0)
                self.assertLess(box[3], 360)

    def test_spectrum_preserves_supported_color_syntax(self):
        active = SpectrumData(1, np.full((31, 64), 200, dtype=np.uint8))
        for kind in ['spectrum-bars', 'spectrum-ring']:
            for primary, secondary, baseline in [('#fff', '#0f0', '#123'), ('red', 'blue', 'black')]:
                for mode in ['solid', 'alternate', 'strength', 'loudness']:
                    with self.subTest(kind=kind, primary=primary, mode=mode):
                        style = main.Style(trackType=kind, color=primary, secondaryColor=secondary,
                                           barColor=baseline, colorMode=mode)
                        image = render_spectrum(640, 360, 0.5, style, active)
                        self.assertIsNotNone(image.getbbox())
                        self.assertEqual(image.getpixel((0, 0))[3], 0)

    def test_style_validation_and_legacy_defaults(self):
        self.assertEqual(main.Style().trackType, 'classic')
        self.assertEqual(main.Style(trackType='converge').trackType, 'converge')
        for field, value in [('trackType', 'bad'), ('spectrumBands', 24), ('spectrumGain', 0), ('spectrumGain', math.nan), ('spectrumScale', 1)]:
            with self.assertRaises(ValidationError):
                main.Style(**{field: value})

    def test_gradient_base_tip_colors_and_cache_copy(self):
        active = SpectrumData(1, np.full((31, 64), 255, dtype=np.uint8))
        for kind in ['spectrum-bars', 'spectrum-ring']:
            style = main.Style(trackType=kind, color='red', secondaryColor='blue', spectrumFill='gradient', spectrumBaseline=False, position=0.5)
            cache = {}
            image = render_spectrum(320, 240, 0.5, style, active, cache)
            pixels = np.asarray(image)
            opaque = pixels[pixels[:, :, 3] == 255]
            self.assertGreater(int(opaque[:, 0].max()), 225)
            self.assertGreater(int(opaque[:, 2].max()), 225)
            self.assertTrue(np.any((opaque[:, 0] > 60) & (opaque[:, 2] > 60)))
            self.assertEqual(len(cache), 1)
            cached = next(iter(cache.values()))
            self.assertEqual(cached.getextrema()[3], (255, 255))
            again = render_spectrum(320, 240, 0.5, style, active, cache)
            np.testing.assert_array_equal(np.asarray(image), np.asarray(again))
            self.assertEqual(len(cache), 1)
            self.assertEqual(image.getpixel((0, 0))[3], 0)

    def test_glow_transparency_silence_and_small_canvas_bounds(self):
        active = SpectrumData(1, np.full((31, 64), 255, dtype=np.uint8))
        silent = SpectrumData(1, np.zeros((31, 64), dtype=np.uint8))
        for kind in ['spectrum-bars', 'spectrum-ring']:
            base = main.Style(trackType=kind, spectrumBaseline=False, position=0.5)
            plain = np.asarray(render_spectrum(320, 240, 0.5, base, active))[:, :, 3]
            glowing = base.model_copy(update={'spectrumGlow': 1})
            halo = np.asarray(render_spectrum(320, 240, 0.5, glowing, active))[:, :, 3]
            self.assertGreater(np.count_nonzero(halo), np.count_nonzero(plain))
            self.assertTrue(np.any((halo > 0) & (halo < 255)))
            self.assertIsNone(render_spectrum(320, 240, 0.5, glowing, silent).getbbox())
            for width, height in [(320, 180), (180, 320), (320, 240)]:
                for position in [0, 1]:
                    with self.subTest(kind=kind, size=(width, height), position=position):
                        extreme = glowing.model_copy(update={'position': position, 'barWidth': 1, 'spectrumScale': 0.9, 'spectrumGap': 0, 'spectrumBands': 16})
                        alpha = np.asarray(render_spectrum(width, height, 0.5, extreme, active))[:, :, 3]
                        border = np.concatenate([alpha[0], alpha[-1], alpha[:, 0], alpha[:, -1]])
                        self.assertEqual(int(border.max()), 0)

    def test_gap_and_caps_change_actual_coverage(self):
        values = np.zeros((31, 64), dtype=np.uint8)
        values[:, :4] = 255
        data = SpectrumData(1, values)
        for kind in ['spectrum-bars', 'spectrum-ring']:
            style = main.Style(trackType=kind, spectrumBands=16, spectrumBaseline=False, spectrumGap=0)
            dense = np.asarray(render_spectrum(320, 240, 0.5, style, data))[:, :, 3]
            loose = np.asarray(render_spectrum(320, 240, 0.5, style.model_copy(update={'spectrumGap': 0.75}), data))[:, :, 3]
            self.assertGreater(np.count_nonzero(dense), np.count_nonzero(loose) * 2)
            square = np.asarray(render_spectrum(320, 240, 0.5, style.model_copy(update={'spectrumCap': 'square'}), data))[:, :, 3]
            self.assertFalse(np.array_equal(dense, square))

    def test_ring_rotation_moves_low_frequency(self):
        values = np.zeros((31, 64), dtype=np.uint8)
        values[:, :4] = 255
        data = SpectrumData(1, values)
        style = main.Style(trackType='spectrum-ring', spectrumBands=16, spectrumBaseline=False, position=0.5)
        top = np.argwhere(np.asarray(render_spectrum(320, 240, 0.5, style, data))[:, :, 3] > 0).mean(axis=0)
        right = np.argwhere(np.asarray(render_spectrum(320, 240, 0.5, style.model_copy(update={'spectrumRotation': 90}), data))[:, :, 3] > 0).mean(axis=0)
        self.assertLess(top[0], 85)
        self.assertGreater(right[1], 195)
        self.assertAlmostEqual(float(top[1]), 160, delta=2)
        self.assertAlmostEqual(float(right[0]), 120, delta=2)

    def test_beauty_defaults_and_validation(self):
        legacy = main.Style(trackType='spectrum-bars')
        self.assertEqual((legacy.spectrumFill, legacy.spectrumGlow, legacy.spectrumGap), ('solid', 0, 0.3))
        self.assertEqual((legacy.spectrumCap, legacy.spectrumBaseline, legacy.spectrumRotation), ('round', True, 0))
        for field, value in [('spectrumFill', 'rainbow'), ('spectrumCap', 'triangle'), ('spectrumGlow', -0.01), ('spectrumGlow', math.nan), ('spectrumGlow', 1.01), ('spectrumGap', -0.1), ('spectrumGap', 0.76), ('spectrumRotation', -181), ('spectrumRotation', math.inf), ('spectrumRotation', 181)]:
            with self.subTest(field=field, value=value), self.assertRaises(ValidationError):
                main.Style(**{field: value})

    def test_api_spectrum_completion_cache_reuse_and_cancellation(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(main, 'DATA_ROOT', Path(folder)):
            source = Path(folder) / 'tone.wav'
            source.write_bytes(b'source')
            media = main.Media('a' * 32, 'tone.wav', source, 1, None, None, True, False)
            with patch.object(main, '_load_media', return_value=media), patch.object(main, '_decode_audio', return_value=tone(440)) as decode:
                client = TestClient(main.app)
                for attempt in range(2):
                    response = client.post('/api/spectrum', json={'mediaId': media.id})
                    self.assertEqual(response.status_code, 202)
                    identifier = response.json()['id']
                    deadline = time.monotonic() + 5
                    while time.monotonic() < deadline:
                        job = client.get('/api/jobs/' + identifier).json()
                        if job['status'] in {'done', 'error'}:
                            break
                        time.sleep(0.01)
                    self.assertEqual(job['status'], 'done', job)
                    self.assertEqual(job['result']['encoding'], 'u8-base64')
                    self.assertGreater(max(base64.b64decode(job['result']['data'])), 0)
                    self.assertEqual(main.JOBS[identifier].result, {'mediaId': media.id})
                    self.assertEqual(client.post('/api/jobs/' + identifier + '/cancel').status_code, 200)
                self.assertEqual(decode.call_count, 1)
                cache, _ = main._spectrum_location(media)
                cache.write_bytes(b'broken')
                main._get_spectrum(media, threading.Event())
                self.assertEqual(decode.call_count, 2)

    def test_no_audio_rejected_before_reserving_worker(self):
        media = main.Media('b' * 32, 'silent.mp4', Path('unused'), 1, 640, 360, False, True)
        with patch.object(main, '_load_media', return_value=media), patch.object(main.EXECUTOR, 'submit') as submit:
            client = TestClient(main.app)
            self.assertEqual(client.post('/api/spectrum', json={'mediaId': media.id}).status_code, 422)
            self.assertEqual(client.post('/api/export', json={'mediaId': media.id, 'style': {'trackType': 'spectrum-ring'}}).status_code, 422)
            self.assertFalse(submit.called)
            self.assertEqual(client.post('/api/export', json={'mediaId': media.id, 'beats': [], 'style': {'trackType': 'classic'}}).status_code, 202)

    def test_cancelled_worker_never_starts_decode(self):
        job = main.Job('cancel-spectrum', 'spectrum')
        job.cancel_event.set()
        with patch.object(main, '_load_media') as load:
            load.return_value.has_audio = True
            main._run_spectrum(job, main.SpectrumRequest(mediaId='x'))
        self.assertEqual(job.status, 'error')
        self.assertIn('取消', job.message)


if __name__ == '__main__':
    unittest.main()
