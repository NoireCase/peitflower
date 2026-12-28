"""Peitflower manual flower-inventory scan worker (Windows x64, local only).

Protocol (one JSON object per line):
  stdin  <- {"cmd":"arm","hotkey":"Ctrl+Alt+H"} / {"cmd":"disarm"} / {"cmd":"ping"} / {"cmd":"shutdown"}
  stdout -> {"event":"ready"} / {"event":"armed","hotkey":"..."} /
            {"event":"triggered"} / {"event":"page","page":{...}} /
            {"event":"error","code":"...","message":"...","fatal":false} ...

The hotkey is a global Windows hotkey. When it fires while the game window is
foreground, the worker captures that window's client area (no cursor, no other
applications), normalizes it, recognizes the current flower-inventory page and
returns only structured values. No screenshot is written to disk or sent out.
"""
from __future__ import annotations

import ctypes
from ctypes import wintypes
import json
from pathlib import Path
import sys
import threading
import time
import traceback

import cv2
import numpy as np

# The embedded python312._pth runs in isolated mode and does not add the script
# directory to sys.path; add it explicitly so flower_vision resolves everywhere.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from flower_vision import FlowerVision, read_page, vision_for

try:
    # MIT-licensed window capture built on Windows.Graphics.Capture. It works
    # per-HWND, so secondary monitors, mixed DPI and 4K/8K frames do not depend
    # on the primary desktop DC coordinates.
    from windows_capture import WindowsCapture
except Exception:  # pragma: no cover - report unavailable WGC at capture time
    WindowsCapture = None

# ---------------------------------------------------------------------------
# Win32 capture + global hotkey binding
# ---------------------------------------------------------------------------

user32 = ctypes.WinDLL("user32", use_last_error=True)
dwmapi = ctypes.WinDLL("dwmapi", use_last_error=True)

WM_HOTKEY = 0x0312
MOD_ALT = 0x0001
MOD_CONTROL = 0x0002
MOD_SHIFT = 0x0004
MOD_WIN = 0x0008
MOD_NOREPEAT = 0x4000
PM_REMOVE = 0x0001
HOTKEY_ID = 0x5046  # "PF"
MOD_ORDER = ("Ctrl", "Alt", "Shift", "Win")
MOD_CODES = {
    "Ctrl": MOD_CONTROL,
    "Alt": MOD_ALT,
    "Shift": MOD_SHIFT,
    "Win": MOD_WIN,
}
MOD_ALIASES = {
    "CTRL": "Ctrl",
    "CONTROL": "Ctrl",
    "ALT": "Alt",
    "SHIFT": "Shift",
    "WIN": "Win",
    "META": "Win",
    "SUPER": "Win",
}


class RECT(ctypes.Structure):
    _fields_ = [("left", wintypes.LONG), ("top", wintypes.LONG),
                ("right", wintypes.LONG), ("bottom", wintypes.LONG)]


class POINT(ctypes.Structure):
    _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]


class MSG(ctypes.Structure):
    _fields_ = [("hwnd", wintypes.HWND), ("message", wintypes.UINT),
                ("wParam", wintypes.WPARAM), ("lParam", wintypes.LPARAM),
                ("time", wintypes.DWORD), ("pt", POINT), ("lPrivate", wintypes.DWORD)]


user32.GetForegroundWindow.argtypes = []
user32.GetForegroundWindow.restype = wintypes.HWND
user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
user32.GetWindowTextLengthW.restype = ctypes.c_int
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(RECT)]
user32.GetClientRect.restype = wintypes.BOOL
user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(RECT)]
user32.GetWindowRect.restype = wintypes.BOOL
user32.ClientToScreen.argtypes = [wintypes.HWND, ctypes.POINTER(POINT)]
user32.ClientToScreen.restype = wintypes.BOOL
user32.RegisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int, wintypes.UINT, wintypes.UINT]
user32.RegisterHotKey.restype = wintypes.BOOL
user32.UnregisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int]
user32.UnregisterHotKey.restype = wintypes.BOOL
user32.GetMessageW.argtypes = [ctypes.POINTER(MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
user32.GetMessageW.restype = ctypes.c_int
user32.PostThreadMessageW.argtypes = [wintypes.DWORD, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.PostThreadMessageW.restype = wintypes.BOOL
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
kernel32.GetCurrentThreadId.argtypes = []
kernel32.GetCurrentThreadId.restype = wintypes.DWORD

dwmapi.DwmGetWindowAttribute.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
dwmapi.DwmGetWindowAttribute.restype = ctypes.c_long
DWMWA_EXTENDED_FRAME_BOUNDS = 9

try:
    # Per-monitor DPI awareness v2: window/client rectangle coordinates must be
    # physical pixels; otherwise GetClientRect / BitBlt disagree on scaled displays.
    user32.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
    user32.SetProcessDpiAwarenessContext.restype = wintypes.BOOL
    user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    try:
        shcore = ctypes.WinDLL("shcore")
        shcore.SetProcessDpiAwareness.argtypes = [ctypes.c_int]
        shcore.SetProcessDpiAwareness(2)
    except Exception:
        pass


class ScanError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def parse_hotkey(text: str) -> tuple[int, int, str]:
    """Parse 'Ctrl+Alt+H' into (RegisterHotKey modifiers, virtual-key, canonical text)."""
    if not isinstance(text, str) or not text.strip():
        raise ValueError("快捷键不能为空。")
    parts = [p.strip() for p in text.split("+") if p.strip()]
    if len(parts) < 2 or len(parts) > 5:
        raise ValueError("快捷键需由修饰键和一个主键组成，例如 Ctrl+Alt+H。")
    modifiers: set[str] = set()
    key_name: str | None = None
    key_vk: int | None = None
    for part in parts:
        upper = part.upper()
        if upper in MOD_ALIASES:
            modifiers.add(MOD_ALIASES[upper])
            continue
        if key_name is not None:
            raise ValueError("快捷键只能包含一个主键，例如 Ctrl+Alt+H。")
        if len(part) == 1 and ("A" <= upper <= "Z" or "0" <= upper <= "9"):
            key_name, key_vk = upper, ord(upper)
        elif upper.startswith("F") and upper[1:].isdigit() and 1 <= int(upper[1:]) <= 24:
            n = int(upper[1:])
            key_name, key_vk = f"F{n}", 0x70 + n - 1
        else:
            raise ValueError("主键仅支持 A–Z、0–9 或 F1–F12。")
    if not modifiers:
        raise ValueError("快捷键至少需要 Ctrl、Alt、Shift 或 Win 中的一个修饰键。")
    if key_vk is None or key_name is None:
        raise ValueError("快捷键缺少主键，例如 Ctrl+Alt+H。")
    mods = 0
    for name in MOD_ORDER:
        if name in modifiers:
            mods |= MOD_CODES[name]
    canonical = "+".join([name for name in MOD_ORDER if name in modifiers] + [key_name])
    return mods | MOD_NOREPEAT, key_vk, canonical


def _foreground_title(hwnd) -> str:
    length = user32.GetWindowTextLengthW(hwnd)
    if length <= 0:
        return ""
    buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buf, length + 1)
    return buf.value


def _is_game_title(title: str) -> bool:
    # Keep this strict, matching MaaPetit's own game-window guard: other games
    # (or a helper window) must never be captured by accident.
    normalized = " ".join(title.split()).casefold()
    return normalized in ("星布谷地", "petit planet", "petitplanet")


def _window_frame_bounds(hwnd) -> RECT | None:
    """Visible window bounds in physical pixels (matches WGC window frames)."""
    bounds = RECT()
    try:
        hr = dwmapi.DwmGetWindowAttribute(
            hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, ctypes.byref(bounds), ctypes.sizeof(bounds)
        )
        if hr == 0 and bounds.right > bounds.left and bounds.bottom > bounds.top:
            return bounds
    except Exception:
        pass
    if user32.GetWindowRect(hwnd, ctypes.byref(bounds)):
        return bounds
    return None


def crop_client_from_frame(
    frame: np.ndarray, client_width: int, client_height: int,
    frame_bounds: RECT | None, client_origin: POINT,
) -> np.ndarray:
    """Extract just the client area from a WGC window frame.

    A windowed capture includes the title bar and resize borders. The WGC frame
    corresponds to DWM's extended frame bounds, so translate the client origin
    from screen space into that frame and crop with proportional scaling for
    any DPI rounding between Win32 and the GPU surface.
    """
    frame_h, frame_w = frame.shape[:2]
    if frame_bounds is None:
        return frame
    bounds_w = int(frame_bounds.right - frame_bounds.left)
    bounds_h = int(frame_bounds.bottom - frame_bounds.top)
    if bounds_w <= 0 or bounds_h <= 0:
        return frame
    scale_x = frame_w / bounds_w
    scale_y = frame_h / bounds_h
    x0 = int(round((client_origin.x - frame_bounds.left) * scale_x))
    y0 = int(round((client_origin.y - frame_bounds.top) * scale_y))
    x1 = x0 + int(round(client_width * scale_x))
    y1 = y0 + int(round(client_height * scale_y))
    x0, y0 = max(0, x0), max(0, y0)
    x1, y1 = min(frame_w, x1), min(frame_h, y1)
    if x1 - x0 < 2 or y1 - y0 < 2:
        raise ValueError("WGC client crop is empty")
    return frame[y0:y1, x0:x1].copy()


_WGC_OPTION_CANDIDATES: tuple[tuple[bool | None, bool | None], ...] = (
    (False, False),  # Win11 (20348+): hide cursor and capture border
    (False, None),   # Win10 2004-22H2 (19041+): hide cursor, OS default border
    (None, None),    # Win10 1903-1909 (18362+): OS default cursor and border
)
_wgc_option_index = 0


def _is_wgc_option_unsupported(exc: Exception) -> bool:
    msg = str(exc).lower()
    return "not supported" in msg and ("border" in msg or "cursor" in msg)


def _grab_wgc_frame(hwnd: int, cursor_capture: bool | None, draw_border: bool | None) -> np.ndarray:
    capture = WindowsCapture(
        window_hwnd=int(hwnd),
        cursor_capture=cursor_capture,
        draw_border=draw_border,
    )
    done = threading.Event()
    holder: dict[str, object] = {}

    @capture.event
    def on_frame_arrived(frame, control):
        if "bgr" not in holder:
            holder["bgr"] = frame.frame_buffer[:, :, :3].copy()
        control.stop()
        done.set()

    @capture.event
    def on_closed():
        holder["closed"] = True
        done.set()

    control = capture.start_free_threaded()
    if not done.wait(4.0):
        control.stop()
        try:
            control.wait()
        except Exception:
            pass
        raise RuntimeError("WGC frame timeout")
    try:
        control.wait()
    except Exception:
        if "bgr" not in holder:
            raise
    if "bgr" not in holder:
        raise RuntimeError("WGC window closed before a frame arrived")
    frame = holder["bgr"]
    assert isinstance(frame, np.ndarray)
    return frame


def _capture_window_wgc(hwnd, client_width: int, client_height: int) -> np.ndarray:
    """Capture one fresh frame of a specific window using Windows Graphics Capture."""
    global _wgc_option_index
    if WindowsCapture is None:
        raise RuntimeError("windows-capture is not installed")
    frame: np.ndarray | None = None
    for idx in range(_wgc_option_index, len(_WGC_OPTION_CANDIDATES)):
        cursor_capture, draw_border = _WGC_OPTION_CANDIDATES[idx]
        try:
            frame = _grab_wgc_frame(int(hwnd), cursor_capture, draw_border)
            _wgc_option_index = idx
            break
        except Exception as exc:
            if _is_wgc_option_unsupported(exc) and idx + 1 < len(_WGC_OPTION_CANDIDATES):
                _wgc_option_index = idx + 1
                continue
            raise
    assert frame is not None
    origin = POINT(0, 0)
    if not user32.ClientToScreen(hwnd, ctypes.byref(origin)):
        raise OSError("ClientToScreen failed")
    bounds = _window_frame_bounds(hwnd)
    return crop_client_from_frame(frame, client_width, client_height, bounds, origin)


def _dark_bar(band: np.ndarray) -> bool:
    """Whether a band is a flat dark letterbox (same tolerance as MaaPetit)."""
    height, width = band.shape[:2]
    if height <= 0 or width <= 0:
        return False
    sample = band[::max(1, height // 8), ::max(1, width // 48), :3]
    bright = np.any(sample > 16, axis=2)
    if np.count_nonzero(bright) <= bright.size // 100:
        return True
    dark_cols = ~np.any(bright, axis=0)
    total_cols = int(dark_cols.size)
    if total_cols == 0 or int(np.count_nonzero(dark_cols)) * 10 < total_cols * 7:
        return False
    padded = np.concatenate(([False], dark_cols, [False]))
    changes = np.flatnonzero(padded[1:] != padded[:-1])
    max_dark_run = int((changes[1::2] - changes[::2]).max()) if changes.size else 0
    return max_dark_run * 3 >= total_cols


def normalize_frame(frame: np.ndarray) -> tuple[np.ndarray, float, float, tuple[int, int]]:
    """Normalize a raw client capture to 1280x720 BGR and residual UI scales.

    Supports native 16:9, a 16:10 render (MaaPetit's MatchWidth style, vertical
    scale 0.9), and a 16:9 render letterboxed inside a 16:10 window (dark bars
    trimmed). Ultrawide and arbitrary aspect ratios are rejected rather than
    silently distorting the card/digit templates.
    """
    height, width = frame.shape[:2]
    aspect = width / height
    ratio_dev = aspect / (16 / 9)
    sy = sx = 1.0
    content = frame
    if abs(ratio_dev - 1.0) <= 0.04:
        pass
    elif abs(ratio_dev - 0.9) <= 0.04:
        inner_height = round(width * 9 / 16)
        top = (height - inner_height) // 2
        bottom = top + inner_height
        if (
            top >= 2
            and bottom + 1 < height
            and _dark_bar(frame[:top - 1])
            and _dark_bar(frame[bottom + 1:])
        ):
            content = frame[top:bottom]
        else:
            sy = 0.9
    else:
        raise ScanError(
            "bad_aspect",
            f"当前游戏客户区为 {width}×{height}，不是 16:9 或 16:10。请把游戏设为 16:9/16:10 窗口或无边框全屏后重试。",
        )
    content_h, content_w = content.shape[:2]
    interpolate = cv2.INTER_AREA if content_w >= 1280 and content_h >= 720 else cv2.INTER_LINEAR
    normalized = (
        cv2.resize(content, (1280, 720), interpolation=interpolate)
        if (content_w, content_h) != (1280, 720)
        else content.copy()
    )
    return normalized, sy, sx, (width, height)


def capture_flower_client_area(expected_hwnd: int) -> tuple[np.ndarray, float, float, tuple[int, int]]:
    """Capture + normalize the foreground game client area to 1280x720 BGR."""
    hwnd = user32.GetForegroundWindow()
    if not hwnd or hwnd != expected_hwnd:
        raise ScanError("not_game", "没有找到前台窗口。请切回《星布谷地》，打开 星球建设 → 植物 → 花 后再按快捷键。")
    title = _foreground_title(hwnd)
    if not _is_game_title(title):
        raise ScanError("not_game", "当前前台窗口不是《星布谷地》。请切回游戏，打开 星球建设 → 植物 → 花 后再按快捷键。")
    rect = RECT()
    if not user32.GetClientRect(hwnd, ctypes.byref(rect)):
        raise ScanError("capture_failed", "无法读取游戏窗口大小，请重新切回游戏后重试。")
    width, height = int(rect.right - rect.left), int(rect.bottom - rect.top)
    if width < 320 or height < 180:
        raise ScanError("capture_failed", "游戏画面太小或已最小化。请将游戏窗口置于前台后重试。")
    try:
        frame = _capture_window_wgc(hwnd, width, height)
        if frame is None or frame.size == 0:
            raise ValueError("空帧")
    except Exception as exc:
        print(f"[capture] {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
        if "graphics capture api is not supported" in str(exc).lower():
            raise ScanError(
                "capture_failed",
                "当前 Windows 版本不支持窗口捕获（需要 Windows 10 1903 及以上版本）。",
            ) from exc
        raise ScanError("capture_failed", "无法捕获游戏窗口，请检查系统窗口捕获权限，切换为窗口或无边框模式后重试。") from exc
    if user32.GetForegroundWindow() != hwnd or not _is_game_title(_foreground_title(hwnd)):
        raise ScanError("not_game", "游戏窗口已切换，本页未计入。请切回游戏重试。")
    if int(frame.max()) < 12 or float(frame.std()) < 1.5:
        raise ScanError(
            "capture_failed",
            "抓到的游戏画面几乎是空白。请尝试将游戏切换为无边框窗口并关闭 HDR 后重试。",
        )
    return normalize_frame(frame)


# ---------------------------------------------------------------------------
# JSON-line event emission
# ---------------------------------------------------------------------------

_emit_lock = threading.Lock()


def emit(payload: dict) -> None:
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    with _emit_lock:
        sys.stdout.write(text + "\n")
        sys.stdout.flush()


class HotkeyListener(threading.Thread):
    def __init__(self, hotkey: str, on_hotkey):
        super().__init__(name="peitflower-hotkey", daemon=True)
        self.hotkey_text = hotkey
        self.on_hotkey = on_hotkey
        self.ready = threading.Event()
        self.ready_code: str | None = None
        self.ready_detail: str | None = None
        self.normalized: str | None = None
        self._stop_event = threading.Event()
        self._thread_id = 0

    def run(self) -> None:
        self._thread_id = int(kernel32.GetCurrentThreadId())
        try:
            mods, vk, canonical = parse_hotkey(self.hotkey_text)
        except ValueError as exc:
            self.ready_code, self.ready_detail = "bad_hotkey", str(exc)
            self.ready.set()
            return
        self.normalized = canonical
        ctypes.set_last_error(0)
        ok = user32.RegisterHotKey(None, HOTKEY_ID, mods, vk)
        if not ok:
            self.ready_code = "hotkey_conflict"
            self.ready_detail = f"无法注册快捷键 {canonical}，它可能已被其他程序占用，请换一个组合。"
            self.ready.set()
            return
        self.ready_code, self.ready_detail = "ok", canonical
        self.ready.set()
        msg = MSG()
        try:
            # RegisterHotKey(NULL, ...) posts WM_HOTKEY to this thread's queue.
            # GetMessage blocks (no busy polling) and stop() wakes it with WM_APP.
            while not self._stop_event.is_set():
                result = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if result == 0 or result == -1:
                    break
                if msg.message == WM_HOTKEY and int(msg.wParam) == HOTKEY_ID:
                    if not self._stop_event.is_set():
                        try:
                            self.on_hotkey()
                        except Exception:
                            traceback.print_exc(file=sys.stderr)
        finally:
            user32.UnregisterHotKey(None, HOTKEY_ID)

    def wait_ready(self, timeout: float = 4.0) -> tuple[str, str]:
        if not self.ready.wait(timeout):
            self.stop()
            return "hotkey_timeout", "注册快捷键超时，请重试。"
        return self.ready_code or "hotkey_failed", self.ready_detail or "无法注册快捷键。"

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread_id:
            user32.PostThreadMessageW(self._thread_id, 0x8000, 0, 0)  # WM_APP: wake GetMessage
        if self.is_alive():
            self.join(timeout=1.5)


class ScannerService:
    def __init__(self) -> None:
        self.vision = FlowerVision()
        self._busy = threading.Lock()
        self._listener: HotkeyListener | None = None

    def arm(self, hotkey: str) -> None:
        self.disarm()
        listener = HotkeyListener(hotkey, self.on_hotkey)
        listener.start()
        code, detail = listener.wait_ready()
        if code != "ok":
            listener.stop()
            emit({"event": "error", "code": code, "message": detail, "fatal": True})
            return
        self._listener = listener
        emit({"event": "armed", "hotkey": listener.normalized})

    def disarm(self) -> None:
        if self._listener is not None:
            self._listener.stop()
            self._listener = None

    def read_frame(self, hwnd: int) -> dict:
        frame, sy, sx, original = capture_flower_client_area(hwnd)
        vision = vision_for(sy, sx) if (sy, sx) != (1.0, 1.0) else self.vision
        try:
            page = read_page(vision, frame)
        except ValueError as exc:
            raise ScanError("page_invalid", str(exc)) from exc
        page["capture"] = {"width": original[0], "height": original[1]}
        return page

    def on_hotkey(self) -> None:
        if not self._busy.acquire(blocking=False):
            # A previous frame is still being recognized. The trigger is ignored
            # rather than queued: hotkey mashing must not apply the same page twice.
            return
        try:
            emit({"event": "triggered"})
            hwnd = user32.GetForegroundWindow()
            page = self.read_frame(hwnd)
            time.sleep(0.15)
            if page != self.read_frame(hwnd):
                raise ScanError("unstable", "花卡或数量仍在变化，请等画面稳定后再按一次快捷键。")
            emit({"event": "page", "page": page})
        except ScanError as exc:
            emit({"event": "error", "code": exc.code, "message": exc.message, "fatal": False})
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            emit({
                "event": "error", "code": "unexpected",
                "message": f"识别当前页时发生异常（{type(exc).__name__}）。请重试；仍失败请重启客户端。",
                "fatal": False,
            })
        finally:
            self._busy.release()


def serve() -> None:
    try:
        sys.stdin.reconfigure(encoding="utf-8")
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass
    try:
        service = ScannerService()
    except Exception as exc:
        emit({"event": "error", "code": "worker_init_failed",
              "message": f"识别组件加载失败（{type(exc).__name__}）。", "fatal": True})
        traceback.print_exc(file=sys.stderr)
        return
    emit({"event": "ready", "pid": int(ctypes.windll.kernel32.GetCurrentProcessId())})
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except Exception:
            emit({"event": "error", "code": "bad_command", "message": "内部命令格式错误。", "fatal": False})
            continue
        if not isinstance(cmd, dict):
            continue
        name = cmd.get("cmd")
        if name == "arm":
            hotkey = cmd.get("hotkey")
            if not isinstance(hotkey, str):
                emit({"event": "error", "code": "bad_hotkey", "message": "快捷键参数无效。", "fatal": True})
                continue
            service.arm(hotkey)
        elif name == "disarm":
            service.disarm()
            emit({"event": "disarmed"})
        elif name == "ping":
            emit({"event": "pong"})
        elif name == "shutdown":
            service.disarm()
            break
        else:
            emit({"event": "error", "code": "unknown_command", "message": "未知的内部命令。", "fatal": False})
    service.disarm()


if __name__ == "__main__":
    serve()
