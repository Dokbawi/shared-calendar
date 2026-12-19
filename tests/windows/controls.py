"""Drive native controls and preview instance handoff without global input."""

import argparse
import ctypes as c
from ctypes import wintypes as w
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

import compare


u = compare.user
send_timeout = compare.bind(u, "SendMessageTimeoutW", c.c_ssize_t, w.HWND, w.UINT,
                            w.WPARAM, w.LPARAM, w.UINT, w.UINT, c.POINTER(c.c_size_t))
child = compare.bind(u, "FindWindowExW", w.HWND, w.HWND, w.HWND, w.LPCWSTR, w.LPCWSTR)
button = compare.bind(u, "GetDlgItem", w.HWND, w.HWND, c.c_int)
move = compare.bind(u, "SetWindowPos", w.BOOL, w.HWND, w.HWND, c.c_int, c.c_int,
                    c.c_int, c.c_int, w.UINT)
alpha = compare.bind(u, "GetLayeredWindowAttributes", w.BOOL, w.HWND, c.c_void_p,
                     c.POINTER(c.c_ubyte), c.c_void_p)
style = compare.bind(u, "GetWindowLongW", w.LONG, w.HWND, c.c_int)
hit_at = compare.bind(u, "WindowFromPoint", w.HWND, w.POINT)
create = compare.bind(u, "CreateWindowExW", w.HWND, w.DWORD, w.LPCWSTR, w.LPCWSTR,
                      w.DWORD, c.c_int, c.c_int, c.c_int, c.c_int, w.HWND, w.HMENU,
                      w.HINSTANCE, c.c_void_p)
destroy = compare.bind(u, "DestroyWindow", w.BOOL, w.HWND)
class_name = compare.bind(u, "GetClassNameW", c.c_int, w.HWND, w.LPWSTR, c.c_int)
enabled = compare.bind(u, "IsWindowEnabled", w.BOOL, w.HWND)

WM_NCHITTEST = 0x0084
WM_COMMAND = 0x0111
WM_HSCROLL = 0x0114
TBM_SETPOS = 0x0405
TRAY_CALLBACK = 0x8001
WM_LBUTTONDBLCLK = 0x0203
NO_ACTIVATE = 0x08000000
TRANSPARENT = 0x20
SWP_NOACTIVATE = 0x10
CLASS = "SharedCalendarRustWindow"


def send(hwnd, message, wparam=0, lparam=0):
    result = c.c_size_t()
    if not send_timeout(hwnd, message, wparam, lparam, 0x3, 5000, c.byref(result)):
        raise c.WinError(c.get_last_error())
    return c.c_ssize_t(result.value).value


def notify_button(window, control):
    hwnd = button(window, control)
    assert hwnd and enabled(hwnd), f"Missing or disabled control {control}"
    # Native Windows buttons can focus their parent when invoked by BM_CLICK or UIA.
    send(window, WM_COMMAND, control, hwnd)  # BN_CLICKED is zero.


def calendar_windows(*pids):
    found = []

    @compare.window_callback
    def collect(hwnd, _):
        pid = w.DWORD()
        compare.get_pid(hwnd, c.byref(pid))
        if pid.value in pids:
            name = c.create_unicode_buffer(64)
            if class_name(hwnd, name, len(name)) and name.value == CLASS:
                found.append(hwnd)
        return True

    compare.enum_windows(collect, 0)
    return found


def locked_style(window):
    return style(window, -20) & (TRANSPARENT | NO_ACTIVATE)  # GWL_EXSTYLE


def packed(x, y):
    return (x & 0xFFFF) | ((y & 0xFFFF) << 16)


def verify_click_through(window, x, y):
    target = create(NO_ACTIVATE | 0x80, "BUTTON", "", 0x90000000,
                    x, y, 80, 80, None, None, None, None)
    if not target:
        raise c.WinError(c.get_last_error())
    try:
        # Put the scratch target immediately behind the calendar without activating either.
        flags = SWP_NOACTIVATE | 0x3  # SWP_NOMOVE | SWP_NOSIZE
        point = w.POINT(x + 1, y + 1)
        assert move(window, None, 0, 0, 0, 0, flags)
        assert move(target, window, 0, 0, 0, 0, flags)
        assert hit_at(point) == window, "Calendar did not own the hit point before locking"
        assert compare.foreground() != window, "Calendar raised to foreground while arranging probes"
        notify_button(window, 101)
        assert compare.foreground() != window, "Lock button moved focus"
        assert locked_style(window) == (TRANSPARENT | NO_ACTIVATE)
        assert send(window, WM_NCHITTEST, 0, packed(point.x, point.y)) == -1
        # Lock also lowers the calendar, so restore the same order for the second probe.
        assert move(window, None, 0, 0, 0, 0, flags)
        assert move(target, window, 0, 0, 0, 0, flags)
        assert hit_at(point) == target, "Calendar intercepted the hit point while locked"
        assert compare.foreground() != window, "Calendar raised to foreground while arranging locked probes"
    finally:
        destroy(target)


def duplicate(exe, env, window, owner, from_state):
    with subprocess.Popen([exe], env=env, cwd=exe.parent,
                          creationflags=compare.NO_WINDOW) as other:
        try:
            assert other.wait(timeout=10) == 0
        except subprocess.TimeoutExpired:
            other.kill()
            raise
    compare.wait_for(lambda: compare.is_visible(window) and not locked_style(window),
                     "existing window visible and unlocked", owner)
    assert calendar_windows(owner.pid, other.pid) == [window]
    print(f"Launching again while {from_state} restored editing in the original window "
          f"(foreground={compare.foreground() == window})", flush=True)


def restore_from_tray(window, from_state):
    send(window, TRAY_CALLBACK, 0, (1 << 16) | WM_LBUTTONDBLCLK)
    assert compare.is_visible(window) and not locked_style(window)
    print(f"Synthetic tray double-click restored the {from_state} preview "
          f"(foreground={compare.foreground() == window})", flush=True)


def check(exe, scratch, exercise_restore):
    compare.set_dpi_context(c.c_void_p(-4))
    local = scratch / "SharedCalendar/Desktop/Preview"
    local.mkdir(parents=True)
    settings = local / "window.json"
    x, y, width, height = compare.geometry()
    layout = dict(X=x, Y=y, Width=width, Height=height, Opacity=88)
    settings.write_text(json.dumps(layout))
    env = {k: v for k, v in os.environ.items()
           if k.upper() != "CALENDAR_ORIGIN" and not k.upper().startswith("WEBVIEW2_")}
    env["LOCALAPPDATA"] = str(scratch)
    for first in (True, False):
        compare.assert_preview_available()
        p = subprocess.Popen([exe], env=env, cwd=exe.parent, creationflags=compare.NO_WINDOW)
        window = None
        try:
            window = compare.wait_for(lambda: compare.window_for(p.pid), "preview", p)
            assert compare.foreground() != window
            assert calendar_windows(p.pid) == [window]
            assert compare.window_bounds(window) == tuple(layout[k] for k in ("X", "Y", "Width", "Height"))
            value = c.c_ubyte()
            assert alpha(window, None, c.byref(value), None)
            assert value.value == (layout["Opacity"] * 255 + 50) // 100
            if first:
                assert send(window, WM_NCHITTEST, 0, packed(x + 1, y + 1)) == 13  # HTTOPLEFT
                assert send(window, WM_NCHITTEST, 0, packed(x + 42, y + 17)) == 2  # HTCAPTION
                slider = child(window, None, "msctls_trackbar32", None)
                assert slider
                send(slider, TBM_SETPOS, 1, 69)
                send(window, WM_HSCROLL, 0, slider)
                assert alpha(window, None, c.byref(value), None) and value.value == 176
                layout.update(X=x + 12, Y=y + 12, Width=width - 35, Height=height - 40, Opacity=69)
                assert move(window, 1, layout["X"], layout["Y"], layout["Width"],
                            layout["Height"], SWP_NOACTIVATE)
                verify_click_through(window, layout["X"], layout["Y"])
                assert compare.foreground() != window, "Lock probe took focus"
                print("Grip, resize, opacity 69, locked hit resolved to scratch target", flush=True)
                if exercise_restore:
                    duplicate(exe, env, window, p, "locked")
                    notify_button(window, 102)
                    assert not compare.is_visible(window)
                    duplicate(exe, env, window, p, "hidden")
            else:
                if exercise_restore:
                    notify_button(window, 101)
                    assert locked_style(window) == (TRANSPARENT | NO_ACTIVATE)
                    restore_from_tray(window, "locked")
                notify_button(window, 102)
                assert not compare.is_visible(window)
                if exercise_restore:
                    restore_from_tray(window, "hidden")
                print("Geometry and opacity restored. Hide control verified.", flush=True)
        finally:
            if p.poll() is None:
                if window:
                    compare.post(window, 0x10, 0, 0)
                else:
                    p.kill()
            try:
                p.wait(timeout=10)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
                raise
        assert p.returncode == 0 and json.loads(settings.read_text()) == layout
    if not exercise_restore:
        print("Duplicate launch and tray restore require --exercise-restore because they may activate the preview")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("--exercise-restore", action="store_true",
                        help="allow the disposable preview to activate during restore checks")
    args = parser.parse_args()
    tmp = tempfile.TemporaryDirectory(prefix="rust-controls-")
    try:
        check(args.exe.resolve(strict=True), Path(tmp.name), args.exercise_restore)
    finally:
        for i in range(40):
            try:
                tmp.cleanup()
                break
            except OSError as error:
                if error.winerror not in (5, 32, 145) or i == 39:
                    raise
                time.sleep(.5)
