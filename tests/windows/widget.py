"""Exercise an isolated calendar's widget on the real Explorer desktop."""

import argparse
import ctypes as c
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

from ctypes import wintypes as w

import compare
import controls

parent = compare.bind(compare.user, "GetParent", w.HWND, w.HWND)
shell = compare.bind(compare.user, "GetShellWindow", w.HWND)
reparent = compare.bind(compare.user, "SetParent", w.HWND, w.HWND, w.HWND)
enum_children = compare.bind(compare.user, "EnumChildWindows", w.BOOL, w.HWND,
                            compare.window_callback, w.LPARAM)
WIDGET_MENU = 208
WS_CHILD = 0x40000000


def calendar(pid):
    normal = controls.calendar_windows(pid)
    if normal:
        return normal[0]
    found = []

    @compare.window_callback
    def probe(hwnd, _):
        owner = w.DWORD()
        compare.get_pid(hwnd, c.byref(owner))
        if owner.value == pid:
            name = c.create_unicode_buffer(64)
            controls.class_name(hwnd, name, len(name))
            if name.value == controls.CLASS:
                found.append(hwnd)
                return False
        return True

    # Include both modern Progman and the older top-level WorkerW.
    if desktop := shell():
        enum_children(desktop, probe, 0)
    worker = None
    while not found and (worker := controls.child(None, worker, "WorkerW", None)):
        enum_children(worker, probe, 0)
    return found[0] if found else None


def docked(window):
    host = parent(window)
    return (host and controls.child(host, None, "SHELLDLL_DefView", None)
            and controls.style(window, -16) & WS_CHILD
            and controls.locked_style(window) == (controls.TRANSPARENT | controls.NO_ACTIVATE))


def execute(exe, assets, scratch):
    fixture = scratch / "app"
    fixture.mkdir()
    target = fixture / "shared-calendar.exe"
    shutil.copyfile(exe, target)
    shutil.copytree(assets / "www", fixture / "www")
    (fixture / compare.LOADER).parent.mkdir(parents=True)
    shutil.copyfile(assets / compare.LOADER, fixture / compare.LOADER)
    assert (fixture / "www/preview/index.html").is_file()
    data = scratch / "data"
    settings = data / "SharedCalendar/Desktop/Preview/window.json"
    settings.parent.mkdir(parents=True)
    geom = compare.geometry()
    base = dict(zip(("X", "Y", "Width", "Height", "Opacity"), (*geom, 72)))
    settings.write_text(json.dumps(base), encoding="utf-8")
    env = {k: v for k, v in os.environ.items()
           if k.upper() != "CALENDAR_ORIGIN" and not k.upper().startswith("WEBVIEW2_")}
    env["LOCALAPPDATA"] = str(data)
    compare.set_dpi_context(c.c_void_p(-4))
    uia = compare.comtypes.client.GetModule("UIAutomationCore.dll")
    automation = compare.comtypes.client.CreateObject(uia.CUIAutomation, interface=uia.IUIAutomation)

    def launch():
        compare.assert_preview_available()
        return subprocess.Popen([target], env=env, cwd=fixture, creationflags=compare.NO_WINDOW)

    def close(process, window):
        if window and process.poll() is None:
            compare.post(window, 0x0010, 0, 0)  # WM_CLOSE
        try:
            assert process.wait(timeout=12) == 0
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
            raise

    def toggle(window):
        controls.send(window, controls.WM_COMMAND, WIDGET_MENU, 0)

    def verify_alpha(window, opacity):
        alpha = c.c_ubyte()
        assert controls.alpha(window, None, c.byref(alpha), None)
        assert alpha.value == (opacity * 255 + 50) // 100

    process = launch()
    window = None
    try:
        window = compare.wait_for(lambda: calendar(process.pid), "regular preview", process)
        assert not parent(window)
        toggle(window)
        assert docked(window), "Widget did not attach to the Explorer desktop"
        assert compare.foreground() != window
        assert compare.is_visible(window)
        assert compare.window_bounds(window) == geom
        assert not compare.is_visible(controls.button(window, 102))
        verify_alpha(window, 72)
        assert controls.send(window, controls.WM_NCHITTEST, 0, controls.packed(geom[0]+1, geom[1]+1)) == -1

        compare.wait_for(lambda: json.loads(settings.read_text()).get("Widget"), "widget saved", process)
        print("Visible desktop child, 72% opacity, hit-test pass through, no focus transfer")
    finally:
        close(process, window)

    process = launch()
    window = None
    try:
        window = compare.wait_for(lambda: calendar(process.pid), "saved widget", process)
        assert docked(window), "Widget was not restored after restart"

        def visible_date_control():
            node = automation.ElementFromHandle(window).FindFirst(
                uia.TreeScope_Descendants,
                automation.CreatePropertyCondition(uia.UIA_NamePropertyId, "다음 달"))
            if node and not node.CurrentIsOffscreen:
                rect = node.CurrentBoundingRectangle
                return rect.right > rect.left and rect.bottom > rect.top
            return False

        compare.wait_for(visible_date_control, "calendar displayed in the restored widget", process)
        verify_alpha(window, 72)
        assert compare.window_bounds(window) == geom
        with subprocess.Popen([target], env=env, cwd=fixture, creationflags=compare.NO_WINDOW) as second:
            assert second.wait(timeout=10) == 0
        compare.wait_for(lambda: not parent(window), "duplicate launch returned to editing", process)
        assert controls.calendar_windows(process.pid, second.pid) == [window]
        assert not controls.locked_style(window)
        assert compare.is_visible(controls.button(window, 102))
        assert compare.window_bounds(window) == geom
        slider = controls.child(window, None, "msctls_trackbar32", None)
        assert slider and compare.is_visible(slider)
        controls.send(slider, controls.TBM_SETPOS, 1, 69)
        controls.send(window, controls.WM_HSCROLL, 0, slider)
        verify_alpha(window, 69)
        x, y, width, height = geom
        moved = (x + 13, y + 9, width - 43, height - 31)
        assert controls.move(window, None, *moved, controls.SWP_NOACTIVATE | 4)
        assert compare.window_bounds(window) == moved
        controls.notify_button(window, 102)  # Widget return
        assert docked(window)
        assert compare.window_bounds(window) == moved
        verify_alpha(window, 69)
        toggle(window)
        assert not parent(window) and not (controls.style(window, -16) & WS_CHILD)
        assert compare.is_visible(window)
        assert compare.window_bounds(window) == moved
        expected = dict(zip(("X", "Y", "Width", "Height", "Opacity"), (*moved, 69)))
        assert json.loads(settings.read_text()) == expected
        print("Calendar displayed after widget startup; duplicate launch opened editing; opacity, resize, return and mode persistence verified")
        toggle(window)
        assert docked(window), "Second entry to widget failed"
        # Simulate lost shell parenting only for the owned fixture.
        assert reparent(window, None)
        compare.wait_for(lambda: docked(window) or (not parent(window) and compare.is_visible(window)),
                         "desktop recovery", process, seconds=8)
        assert compare.window_bounds(window) == moved
        print("Parent loss left a visible calendar at the saved geometry")
    finally:
        close(process, window)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("assets", type=Path, help="Preview www and WebView2 loader")
    args = parser.parse_args()
    temp = tempfile.TemporaryDirectory(prefix="calendar-widget-")
    try:
        execute(args.exe.resolve(strict=True), args.assets.resolve(strict=True), Path(temp.name))
    finally:
        for attempt in range(40):
            try:
                temp.cleanup()
                break
            except OSError as error:
                if error.winerror not in (5, 32, 145) or attempt == 39:
                    raise
                time.sleep(0.5)
