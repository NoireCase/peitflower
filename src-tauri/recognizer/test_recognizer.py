"""Offline regression checks for the bundled recognizer (no game required).

Run with:
    src-tauri/recognizer/runtime/python/python.exe src-tauri/recognizer/test_recognizer.py
"""
from __future__ import annotations

import sys
import unittest
from unittest.mock import patch
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from flower_vision import DATA, FlowerVision, read_page  # noqa: E402
import worker  # noqa: E402
from worker import POINT, RECT, ScanError, crop_client_from_frame, normalize_frame, parse_hotkey  # noqa: E402


def digit_patch(ui, label: int, width: int) -> np.ndarray:
    template = ui["digits"][ui["labels"] == label][0]
    resized = cv2.resize(template, (width, 12), interpolation=cv2.INTER_AREA)
    return np.clip(np.stack([resized - 8, resized, resized + 7], axis=2), 0, 255).astype(np.uint8)


def inventory_page(left: int, icons=range(12), *, width: int = 734, count: int = 2,
                   progress: bool = True) -> np.ndarray:
    """Build a synthetic 1280x720 flower-inventory frame using the real atlases."""
    frame = np.zeros((720, 1280, 3), np.uint8)
    with np.load(DATA / "flower_inventory.npz") as atlas, np.load(DATA / "flower_ui.npz") as ui:
        artwork = atlas["icons"]
        for index, icon in enumerate(icons):
            x = 29 + index * 87
            if not 0 <= x <= 1200:
                continue
            tile = frame[610:690, x:x + 80]
            tile[:] = (75, 83, 90)
            tile[6:75, 5:74] = cv2.resize(artwork[icon], (69, 69))
            tile[56:75, 49:73] = tile[0, 0]
            if count < 10:
                tile[58:70, 59:67] = digit_patch(ui, count, 8)
            elif count == 31:
                # Mirrors the upstream regression for a narrow "1" on a wide card.
                tile[58:70, 47:54] = digit_patch(ui, 3, 7)
                tile[58:70, 58:63] = digit_patch(ui, 1, 5)
            else:
                raise ValueError("unsupported synthetic count")
    if progress:
        frame[699:709, left:left + width] = (120, 134, 140)
    return frame


class RecognizerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.vision = FlowerVision()

    def test_atlas_has_93_colors_and_186_stage_icons(self) -> None:
        self.assertEqual(len(self.vision.names), 93)
        self.assertEqual(len(set(self.vision.names)), 93)
        self.assertEqual(self.vision.icons.shape[0], 186)
        self.assertEqual(set(self.vision.ui["labels"].tolist()), set(range(10)))

    def test_every_bud_and_plant_atlas_icon_round_trips(self) -> None:
        total = 2 * len(self.vision.names)
        for start in range(0, total, 12):
            icons = range(start, min(start + 12, total))
            cards = self.vision.stacks(inventory_page(35, icons=icons))
            self.assertEqual(
                [(card.name, card.bud) for card in cards],
                [(self.vision.names[i // 2], i % 2 == 0) for i in icons],
            )
            self.assertTrue(all(card.count == 2 for card in cards))

    def test_narrow_one_in_quantity_31(self) -> None:
        frame = inventory_page(35, icons=[0], count=31)
        cards = self.vision.stacks(frame)
        self.assertEqual(len(cards), 1)
        self.assertEqual((cards[0].name, cards[0].bud, cards[0].count), (self.vision.names[0], True, 31))

    def test_blank_frame_has_no_cards(self) -> None:
        self.assertEqual(self.vision.stacks(np.zeros((720, 1280, 3), np.uint8)), [])
        self.assertIsNone(self.vision.page_progress(np.zeros((720, 1280, 3), np.uint8)))

    def test_read_page_reports_stage_counts_and_endpoints(self) -> None:
        frame = inventory_page(35, icons=[0, 1, 26, 27])
        page = read_page(self.vision, frame)
        self.assertEqual(page["progress"]["left"], 35)
        self.assertTrue(page["progress"]["atLeft"])
        self.assertFalse(page["progress"]["atRight"])
        self.assertEqual(
            [(c["flower"], c["stage"], c["count"]) for c in page["cards"]],
            [(self.vision.names[0], "bud", 2), (self.vision.names[0], "plant", 2),
             (self.vision.names[13], "bud", 2), (self.vision.names[13], "plant", 2)],
        )
        self.assertEqual(page["unreadable"], 0)

    def test_read_page_last_page_and_invalid_page(self) -> None:
        last = read_page(self.vision, inventory_page(511, icons=[0, 1], width=734))
        self.assertTrue(last["progress"]["atRight"])
        self.assertFalse(last["progress"]["singlePage"])
        with self.assertRaises(ValueError):
            read_page(self.vision, np.zeros((720, 1280, 3), np.uint8))

    def test_read_page_without_scroll_bar_is_single_page(self) -> None:
        frame = inventory_page(35, icons=[0, 1, 26, 27], progress=False)
        self.assertIsNone(self.vision.page_progress(frame))
        page = read_page(self.vision, frame)
        self.assertEqual(len(page["cards"]), 4)
        progress = page["progress"]
        self.assertTrue(progress["singlePage"])
        self.assertTrue(progress["atLeft"])
        self.assertTrue(progress["atRight"])
        # Without either a progress bar or any recognizable flower cards it is
        # not safe to assume an empty inventory screen.
        with self.assertRaises(ValueError):
            read_page(self.vision, np.zeros((720, 1280, 3), np.uint8))

    def test_capture_geometry_supports_16_9_16_10_and_letterbox(self) -> None:
        fixture = inventory_page(35, icons=[0, 1, 26, 27])
        # Native 16:9: resized, residual scales stay 1.
        raw99 = cv2.resize(fixture, (1920, 1080), interpolation=cv2.INTER_LINEAR)
        norm, sy, sx, original = normalize_frame(raw99)
        self.assertEqual((norm.shape, sy, sx, original), ((720, 1280, 3), 1.0, 1.0, (1920, 1080)))
        self.assertEqual(len(self.vision.stacks(norm)), 4)

        # Native 16:10 (MatchWidth-like): normalized to 1280x720, vertical scale 0.9.
        raw1610 = np.full((1000, 1600, 3), 70, np.uint8)
        norm, sy, sx, original = normalize_frame(raw1610)
        self.assertEqual((norm.shape, sy, sx, original), ((720, 1280, 3), 0.9, 1.0, (1600, 1000)))

        # 16:9 content letterboxed in a 16:10 window: dark bars are trimmed, scales stay 1.
        letterboxed = np.zeros((1000, 1600, 3), np.uint8)
        letterboxed[50:950] = cv2.resize(fixture, (1600, 900), interpolation=cv2.INTER_LINEAR)
        norm, sy, sx, original = normalize_frame(letterboxed)
        self.assertEqual((norm.shape, sy, sx, original), ((720, 1280, 3), 1.0, 1.0, (1600, 1000)))
        self.assertEqual(len(self.vision.stacks(norm)), 4)

        # Unsupported aspect ratios are rejected instead of distorting templates.
        with self.assertRaises(ScanError) as ctx:
            normalize_frame(np.full((800, 1920, 3), 70, np.uint8))
        self.assertEqual(ctx.exception.code, "bad_aspect")

    def test_wgc_window_frame_crops_to_client_area(self) -> None:
        fixture = inventory_page(35, icons=[0, 1, 26, 27])
        # DWM visible frame (1284x774) contains the 1280x720 client at (2,52).
        window_frame = np.full((774, 1284, 3), 70, np.uint8)
        window_frame[52:772, 2:1282] = fixture
        bounds = RECT(110, 100, 1394, 874)
        cropped = crop_client_from_frame(window_frame, 1280, 720, bounds, POINT(112, 152))
        self.assertEqual(cropped.shape, (720, 1280, 3))
        self.assertTrue(np.array_equal(cropped, fixture))
        self.assertEqual(len(self.vision.stacks(cropped)), 4)

    def test_partial_tens_digit_cannot_turn_31_into_1(self):
        for cut in range(3, 11):
            with self.subTest(cut=cut):
                frame = inventory_page(35, icons=[0], count=31)
                frame[668:668+cut, 76:83] = (75, 83, 90)
                self.assertIsNone(self.vision.stacks(frame)[0].count)

    def test_ambiguous_page_never_completes_as_single(self):
        frame = inventory_page(246, icons=[0])
        frame[699:709, 246:980] = (109, 134, 140)
        self.assertIsNone(self.vision.page_progress(frame))
        with self.assertRaisesRegex(ValueError, "单页"):
            read_page(self.vision, frame)
        frame = inventory_page(35, icons=[0], progress=False)
        frame[665:683, 63:102] = (75, 83, 90)
        with self.assertRaisesRegex(ValueError, "单页"):
            read_page(self.vision, frame)
        with self.assertRaisesRegex(ValueError, "单页"):
            read_page(self.vision, inventory_page(35, icons=range(14), progress=False))

    def test_highlighted_card_rejects_whole_page(self):
        frame = inventory_page(35, icons=[0, 1], progress=False)
        tile = frame[610:690, 29:109]
        tile[np.all(tile == (75, 83, 90), axis=2)] = (95, 107, 114)
        with self.assertRaisesRegex(ValueError, "高亮"):
            read_page(self.vision, frame)

    def test_single_trigger_needs_two_matching_frames(self):
        service = worker.ScannerService()
        first = inventory_page(35, icons=[0], progress=False)
        second = inventory_page(35, icons=[0], count=31, progress=False)
        for other, expected in [(first, "page"), (second, "error")]:
            with patch.object(worker, "user32") as ui, patch.object(worker, "emit") as emit, \
                 patch.object(worker, "capture_flower_client_area", side_effect=[
                     (img, 1., 1., (1280, 720)) for img in (first, other)
                 ]):
                ui.GetForegroundWindow.return_value = 42
                service.on_hotkey()
                self.assertEqual([call.args[0]["event"] for call in emit.call_args_list], ["triggered", expected])
                if expected == "error":
                    self.assertEqual(emit.call_args.args[0]["code"], "unstable")

    def test_capture_fails_closed_and_discards_focus_change(self):
        def client_size(hwnd, rect):
            rect._obj.right, rect._obj.bottom = 1280, 720
            return True
        with patch.object(worker, "user32") as ui, patch.object(worker, "_foreground_title", return_value="星布谷地"), \
             patch.object(worker, "_capture_window_wgc") as capture:
            ui.GetClientRect.side_effect = client_size
            ui.GetForegroundWindow.return_value = 42
            capture.side_effect = RuntimeError("WGC unavailable")
            with self.assertRaises(worker.ScanError) as err:
                worker.capture_flower_client_area(42)
            self.assertEqual(err.exception.code, "capture_failed")
            ui.GetDC.assert_not_called()
            capture.side_effect = None
            capture.return_value = inventory_page(35)
            ui.GetForegroundWindow.side_effect = [42, 43]
            with self.assertRaises(worker.ScanError) as err:
                worker.capture_flower_client_area(42)
            self.assertEqual(err.exception.code, "not_game")

    def test_wgc_fallback_win10_border_and_cache(self) -> None:
        fixture = inventory_page(35, icons=[0, 1])
        calls: list[tuple[bool | None, bool | None]] = []

        class FakeFrame:
            frame_buffer = np.concatenate(
                [fixture, np.full((720, 1280, 1), 255, np.uint8)], axis=2
            )

        class FakeControl:
            def stop(self) -> None:
                pass

            def wait(self) -> None:
                pass

        class FakeCapture:
            def __init__(self, window_hwnd=None, cursor_capture=None, draw_border=None) -> None:
                self.opts = (cursor_capture, draw_border)
                self.handlers: dict[str, object] = {}

            def event(self, fn):
                self.handlers[fn.__name__] = fn
                return fn

            def start_free_threaded(self):
                calls.append(self.opts)
                if self.opts == (False, False):
                    raise Exception(
                        "Capture session threw an exception: Graphics capture error: "
                        "Toggling the capture border is not supported by the Graphics Capture API on this platform."
                    )
                self.handlers["on_frame_arrived"](FakeFrame(), FakeControl())
                return FakeControl()

        with patch.object(worker, "_wgc_option_index", 0), \
             patch.object(worker, "WindowsCapture", FakeCapture), \
             patch.object(worker, "user32") as ui, \
             patch.object(worker, "_window_frame_bounds", return_value=RECT(0, 0, 1280, 720)):
            ui.ClientToScreen.return_value = True
            first = worker._capture_window_wgc(42, 1280, 720)
            self.assertEqual(first.shape, (720, 1280, 3))
            self.assertTrue(np.array_equal(first, fixture))
            self.assertEqual(worker._wgc_option_index, 1)
            self.assertEqual(calls, [(False, False), (False, None)])

            second = worker._capture_window_wgc(42, 1280, 720)
            self.assertEqual(second.shape, (720, 1280, 3))
            self.assertEqual(calls, [(False, False), (False, None), (False, None)])

    def test_wgc_fallback_win10_1903_cursor_and_border(self) -> None:
        fixture = inventory_page(35, icons=[0])
        calls: list[tuple[bool | None, bool | None]] = []

        class FakeFrame:
            frame_buffer = np.concatenate(
                [fixture, np.full((720, 1280, 1), 255, np.uint8)], axis=2
            )

        class FakeControl:
            def stop(self) -> None:
                pass

            def wait(self) -> None:
                pass

        class FakeCapture:
            def __init__(self, window_hwnd=None, cursor_capture=None, draw_border=None) -> None:
                self.opts = (cursor_capture, draw_border)
                self.handlers: dict[str, object] = {}

            def event(self, fn):
                self.handlers[fn.__name__] = fn
                return fn

            def start_free_threaded(self):
                calls.append(self.opts)
                if self.opts == (False, False):
                    raise Exception(
                        "Capture session threw an exception: Graphics capture error: "
                        "Toggling the capture border is not supported by the Graphics Capture API on this platform."
                    )
                if self.opts == (False, None):
                    raise Exception(
                        "Capture session threw an exception: Graphics capture error: "
                        "Toggling cursor capture is not supported by the Graphics Capture API on this platform."
                    )
                self.handlers["on_frame_arrived"](FakeFrame(), FakeControl())
                return FakeControl()

        with patch.object(worker, "_wgc_option_index", 0), \
             patch.object(worker, "WindowsCapture", FakeCapture), \
             patch.object(worker, "user32") as ui, \
             patch.object(worker, "_window_frame_bounds", return_value=RECT(0, 0, 1280, 720)):
            ui.ClientToScreen.return_value = True
            frame = worker._capture_window_wgc(42, 1280, 720)
            self.assertEqual(frame.shape, (720, 1280, 3))
            self.assertEqual(worker._wgc_option_index, 2)
            self.assertEqual(calls, [(False, False), (False, None), (None, None)])

    def test_wgc_unsupported_platform_does_not_retry_and_reports_version(self) -> None:
        calls: list[tuple[bool | None, bool | None]] = []

        class FakeCapture:
            def __init__(self, window_hwnd=None, cursor_capture=None, draw_border=None) -> None:
                self.opts = (cursor_capture, draw_border)

            def event(self, fn):
                return fn

            def start_free_threaded(self):
                calls.append(self.opts)
                raise Exception(
                    "Graphics capture error: The Graphics Capture API is not supported on this platform."
                )

        def client_size(hwnd, rect):
            rect._obj.right, rect._obj.bottom = 1280, 720
            return True

        with patch.object(worker, "_wgc_option_index", 0), \
             patch.object(worker, "WindowsCapture", FakeCapture), \
             patch.object(worker, "user32") as ui, \
             patch.object(worker, "_foreground_title", return_value="星布谷地"):
            ui.GetClientRect.side_effect = client_size
            ui.GetForegroundWindow.return_value = 42
            with self.assertRaises(worker.ScanError) as err:
                worker.capture_flower_client_area(42)
            self.assertEqual(err.exception.code, "capture_failed")
            self.assertIn("Windows 10 1903", err.exception.message)
            self.assertEqual(calls, [(False, False)])
            self.assertEqual(worker._wgc_option_index, 0)

    def test_hotkey_parser(self) -> None:
        mods, vk, canonical = parse_hotkey("ctrl+alt+h")
        self.assertEqual(canonical, "Ctrl+Alt+H")
        self.assertEqual(vk, ord("H"))
        self.assertEqual(mods & 0x4000, 0x4000)
        self.assertEqual(parse_hotkey("Alt+F8")[2], "Alt+F8")
        self.assertEqual(parse_hotkey("Shift+Win+C")[2], "Shift+Win+C")
        for bad in ("H+C", "Ctrl+Alt", "Ctrl+Alt+HH", "Ctrl+Alt+Delete", ""):
            with self.assertRaises(ValueError):
                parse_hotkey(bad)


if __name__ == "__main__":
    unittest.main(verbosity=2)
