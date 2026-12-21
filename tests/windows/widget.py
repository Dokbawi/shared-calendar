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
screen_to_client = compare.bind(compare.user, "ScreenToClient", w.BOOL, w.HWND, c.POINTER(w.POINT))
child_at = compare.bind(compare.user, "ChildWindowFromPointEx", w.HWND, w.HWND, w.POINT, w.UINT)
ancestor = compare.bind(compare.user, "GetAncestor", w.HWND, w.HWND, w.UINT)
WM_CONTEXTMENU = 0x007B
WS_CHILD = 0x40000000
WS_POPUP = 0x80000000
CWP_ALL = 0
CWP_SKIPINVISIBLE = 1
CWP_SKIPDISABLED = 2
CWP_SKIPTRANSPARENT = 4
GA_ROOT = 2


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


def visible_widget(window):
    return (docked(window) and compare.is_visible(window)
            and not compare.is_visible(controls.button(window, 102)))


def visible_editor(window):
    style = controls.style(window, -16)
    slider = controls.child(window, None, "msctls_trackbar32", None)
    return (not parent(window) and not (style & WS_CHILD) and style & WS_POPUP
            and not controls.locked_style(window) and compare.is_visible(window)
            and slider and compare.is_visible(slider) and controls.enabled(slider))


def verify_body_click_through(window, geometry):
    host = parent(window)
    x, y, width, height = geometry
    points = [w.POINT(x + width * column // 4, y + height * row // 4)
              for row in range(1, 4) for column in range(1, 4)]
    exposed = next((p for p in points if ancestor(controls.hit_at(p), GA_ROOT) == host), None)
    screen = exposed or points[4]
    point = w.POINT(screen.x, screen.y)
    assert screen_to_client(host, c.byref(point))
    target = controls.create(controls.NO_ACTIVATE, "BUTTON", "", WS_CHILD | 0x10000000,
                             point.x - 4, point.y - 4, 9, 9, host, None, None, None)
    if not target:
        raise c.WinError(c.get_last_error())
    try:
        assert controls.move(target, window, 0, 0, 0, 0, controls.SWP_NOACTIVATE | 3)
        assert child_at(host, point, CWP_ALL) == window, "Widget was not above the body hit target"
        assert child_at(host, point, CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT) == target
        assert controls.send(window, controls.WM_NCHITTEST, 0, controls.packed(screen.x, screen.y)) == -1
        if exposed:
            assert controls.hit_at(screen) == target, "Widget intercepted a desktop body hit"
            print("WindowFromPoint resolved the widget body to the underlying scratch button")
        else:
            print("Widget body hit resolved to underlying scratch button within Explorer; "
                  "global WindowFromPoint skipped because a foreground window covered the desktop")
    finally:
        controls.destroy(target)


def popup_for(pid):
    found = []

    @compare.window_callback
    def check(hwnd, _):
        owner = w.DWORD()
        compare.get_pid(hwnd, c.byref(owner))
        if owner.value == pid and compare.is_visible(hwnd):
            name = c.create_unicode_buffer(32)
            controls.class_name(hwnd, name, len(name))
            if name.value == "#32768":
                found.append(hwnd)
                return False
        return True

    compare.enum_windows(check, 0)
    return found[0] if found else None


def verify_frame(window, process, width_dip=2):
    """Sample the layered window itself, even when another app covers it."""
    get_dc = compare.bind(compare.user, "GetDC", w.HDC, w.HWND)
    release = compare.bind(compare.user, "ReleaseDC", c.c_int, w.HWND, w.HDC)
    pixel = compare.bind(c.WinDLL("gdi32"), "GetPixel", w.DWORD, w.HDC, c.c_int, c.c_int)
    dpi = compare.bind(compare.user, "GetDpiForWindow", w.UINT, w.HWND)(window)
    thickness = max(1, (width_dip * dpi + 48) // 96)
    _, _, width, height = compare.window_bounds(window)

    def painted():
        dc = get_dc(window)
        assert dc
        try:
            edge = pixel(dc, 0, 0)
            if edge == 0xFFFFFFFF or edge == pixel(dc, thickness, height // 2):
                return False
            for d in range(thickness):
                for x in (d, width // 2, width - 1 - d):
                    for y in (d, height // 2, height - 1 - d):
                        if (x != width // 2 or y != height // 2) and pixel(dc, x, y) != edge:
                            return False
            return True
        finally:
            release(window, dc)

    compare.wait_for(painted, "continuous outer frame on all four sides", process, seconds=4)
    print(f"Frame {thickness}px at {width}x{height} verified")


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
            if popup := popup_for(process.pid):
                compare.post(popup, 0x001F, 0, 0)  # WM_CANCELMODE
            compare.post(window, 0x0010, 0, 0)  # WM_CLOSE
        try:
            assert process.wait(timeout=12) == 0
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
            raise

    def menu_select(window, process, label):
        x, y, _, _ = compare.window_bounds(window)
        assert compare.post(window, controls.TRAY_CALLBACK, controls.packed(x + 9, y + 9),
                            (1 << 16) | WM_CONTEXTMENU)
        popup = compare.wait_for(lambda: popup_for(process.pid), "calendar tray popup", process, seconds=3)
        try:
            menu = automation.ElementFromHandle(popup)
            item = menu.FindFirst(uia.TreeScope_Descendants,
                                  automation.CreatePropertyCondition(uia.UIA_NamePropertyId, label))
            assert item and item.CurrentProcessId == process.pid, f"Calendar menu item unavailable: {label}"
            item.GetCurrentPattern(uia.UIA_InvokePatternId).QueryInterface(
                uia.IUIAutomationInvokePattern).Invoke()
            compare.wait_for(lambda: not popup_for(process.pid), "calendar tray menu closed", process, seconds=3)
        finally:
            if popup_for(process.pid) == popup:
                compare.post(popup, 0x001F, 0, 0)  # WM_CANCELMODE, only the fixture's menu.

    def toggle(window, process):
        menu_select(window, process, "바탕화면 위젯")

    def verify_alpha(window, opacity):
        alpha = c.c_ubyte()
        assert controls.alpha(window, None, c.byref(alpha), None)
        assert alpha.value == (opacity * 255 + 50) // 100

    process = launch()
    window = None
    try:
        window = compare.wait_for(lambda: calendar(process.pid), "regular preview", process)
        assert not parent(window)
        verify_frame(window, process)
        toggle(window, process)
        compare.wait_for(lambda: visible_widget(window), "tray menu attached the widget", process, seconds=5)
        assert compare.foreground() != window
        assert compare.is_visible(window)
        assert compare.window_bounds(window) == geom
        assert not compare.is_visible(controls.button(window, 102))
        verify_alpha(window, 72)
        verify_body_click_through(window, geom)

        compare.wait_for(lambda: json.loads(settings.read_text()).get("Widget"), "widget saved", process)
        print("Visible desktop child, 72% opacity, hit-test pass through, no focus transfer")
    finally:
        close(process, window)

    custom = {"Width": 4, "Color": 0xA44826}
    settings.write_text(json.dumps({**json.loads(settings.read_text()), "Frame": custom}), encoding="utf-8")
    process = launch()
    window = None
    try:
        window = compare.wait_for(lambda: calendar(process.pid), "saved widget", process)
        compare.wait_for(lambda: visible_widget(window), "saved widget attached at startup", process, seconds=5)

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
        verify_frame(window, process, 4)
        menu_select(window, process, "달력 편집")
        compare.wait_for(lambda: visible_editor(window), "tray menu returned to editing", process, seconds=5)
        assert controls.calendar_windows(process.pid) == [window]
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
        verify_frame(window, process, 4)
        controls.notify_button(window, 102)  # Widget return
        compare.wait_for(lambda: visible_widget(window), "edit window returned to widget", process, seconds=5)
        assert compare.window_bounds(window) == moved
        verify_alpha(window, 69)
        toggle(window, process)
        compare.wait_for(lambda: visible_editor(window), "tray menu restored regular mode", process, seconds=5)
        assert compare.window_bounds(window) == moved
        expected = dict(zip(("X", "Y", "Width", "Height", "Opacity"), (*moved, 69)))
        expected["Frame"] = custom
        compare.wait_for(lambda: json.loads(settings.read_text()) == expected,
                         "regular-mode settings saved", process, seconds=5)
        print("Calendar displayed after widget startup; tray edit opened the same window; opacity, resize, return and mode persistence verified")
        toggle(window, process)
        compare.wait_for(lambda: visible_widget(window) and json.loads(settings.read_text()).get("Widget"),
                         "widget reattached and persisted before simulating parent loss", process, seconds=5)
        # Simulate lost shell parenting only for the owned fixture.
        host = parent(window)
        assert reparent(window, None) == host
        assert parent(window) != host

        def recovered():
            if visible_widget(window):
                return "reattached"
            if visible_editor(window):
                return "fallback"
            return None

        outcome = compare.wait_for(recovered, "desktop timer completed recovery", process, seconds=8)
        assert compare.window_bounds(window) == moved
        verify_alpha(window, 69)
        if outcome == "reattached":
            assert compare.is_visible(window)
            assert json.loads(settings.read_text()).get("Widget")
            verify_body_click_through(window, moved)
            print("Desktop timer reattached the widget at the saved position and opacity")
        else:
            compare.wait_for(lambda: not json.loads(settings.read_text()).get("Widget"),
                             "fallback mode saved", process)
            slider = controls.child(window, None, "msctls_trackbar32", None)
            controls.send(slider, controls.TBM_SETPOS, 1, 63)
            controls.send(window, controls.WM_HSCROLL, 0, slider)
            verify_alpha(window, 63)
            compare.wait_for(lambda: json.loads(settings.read_text()).get("Opacity") == 63,
                             "fallback editor change persisted", process)
            print("Desktop timer returned to a visible regular window with popup style, "
                  "click-through cleared and usable editor; opacity changed and saved")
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
