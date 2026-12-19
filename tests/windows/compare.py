"""Compare isolated 0.3 and Rust Windows calendar previews without activating their windows."""

import argparse
import csv
import ctypes
from ctypes import wintypes
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

import comtypes.client
import psutil


ROOT = Path(__file__).resolve().parents[2]
LOADER = Path("runtimes/win-x64/native/WebView2Loader.dll")
SIZE = (960, 690)
NO_WINDOW = subprocess.CREATE_NO_WINDOW

user = ctypes.WinDLL("user32", use_last_error=True)
kernel = ctypes.WinDLL("kernel32", use_last_error=True)
window_callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


def bind(dll, name, result, *arguments):
    function = getattr(dll, name)
    function.restype = result
    function.argtypes = arguments
    return function


enum_windows = bind(user, "EnumWindows", wintypes.BOOL, window_callback, wintypes.LPARAM)
get_pid = bind(user, "GetWindowThreadProcessId", wintypes.DWORD, wintypes.HWND,
               ctypes.POINTER(wintypes.DWORD))
is_visible = bind(user, "IsWindowVisible", wintypes.BOOL, wintypes.HWND)
get_rect = bind(user, "GetWindowRect", wintypes.BOOL, wintypes.HWND, ctypes.POINTER(wintypes.RECT))
foreground = bind(user, "GetForegroundWindow", wintypes.HWND)
get_style = bind(user, "GetWindowLongW", wintypes.LONG, wintypes.HWND, ctypes.c_int)
set_style = bind(user, "SetWindowLongW", wintypes.LONG, wintypes.HWND, ctypes.c_int, wintypes.LONG)
post = bind(user, "PostMessageW", wintypes.BOOL, wintypes.HWND, wintypes.UINT,
            wintypes.WPARAM, wintypes.LPARAM)
system_parameters = bind(user, "SystemParametersInfoW", wintypes.BOOL, wintypes.UINT,
                         wintypes.UINT, ctypes.c_void_p, wintypes.UINT)
set_dpi_context = bind(user, "SetProcessDpiAwarenessContext", wintypes.BOOL, ctypes.c_void_p)
open_mutex = bind(kernel, "OpenMutexW", wintypes.HANDLE, wintypes.DWORD,
                  wintypes.BOOL, wintypes.LPCWSTR)
close_handle = bind(kernel, "CloseHandle", wintypes.BOOL, wintypes.HANDLE)


def run(*arguments, **options):
    return subprocess.run(arguments, check=True, creationflags=NO_WINDOW, timeout=120, **options)


def assert_preview_available():
    whoami = Path(os.environ["SystemRoot"]) / "System32/whoami.exe"
    csv_result = run(whoami, "/user", "/fo", "csv", "/nh", capture_output=True)
    (_, sid), = csv.reader(csv_result.stdout.decode("ascii", errors="replace").strip().splitlines())
    mutex = open_mutex(0x00100000, False, rf"Local\SharedCalendar.Desktop.{sid}.RustPreview")
    if mutex:
        close_handle(mutex)
        raise RuntimeError("Rust preview is already running")
    if ctypes.get_last_error() != 2:  # ERROR_FILE_NOT_FOUND
        raise ctypes.WinError(ctypes.get_last_error())


def legacy_build(scratch):
    desktop = scratch / "client/desktop"
    desktop.mkdir(parents=True)
    for source in (ROOT / "client/desktop").iterdir():
        if source.suffix in (".cs", ".csproj", ".ico"):
            shutil.copyfile(source, desktop / source.name)
    for relative in (
        "client/desktop/preview/index.html", "client/desktop/preview/preview.mjs",
        "client/access/icon.svg", "client/access/access.css", "client/calendar/month.css",
        "client/calendar/month.mjs", "client/calendar/occurrences.mjs",
        "client/dates/index.mjs", "client/sync/editor.mjs", "client/sync/editor.css",
        "client/mobile/reminders.mjs", "server/holidays/reference.mjs",
    ):
        target = scratch / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / relative, target)

    main = desktop / "Program.cs"
    program = main.read_text(encoding="utf-8-sig")
    edits = (
        ("Local\\SharedCalendar.Desktop.", f"Local\\CalendarCompare.{scratch.name}."),
        ("Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)",
         'Environment.GetEnvironmentVariable("CALENDAR_DATA_FIXTURE")!'),
    )
    for old, new in edits:
        if program.count(old) != 1:
            raise RuntimeError(f"Unexpected legacy source: {old}")
        program = program.replace(old, new)
    main.write_text(program, encoding="utf-8")

    output = scratch / "legacy"
    run("dotnet", "publish", desktop / "SharedCalendar.Desktop.csproj", "-c", "Release",
        "-o", output, "-p:Version=0.3.0", "-p:DesktopUpdatePublicKey=", "-p:NuGetAudit=false")
    return output / "SharedCalendar.Desktop.exe"


def window_for(pid):
    found = []

    @window_callback
    def check(hwnd, _):
        owner = wintypes.DWORD()
        get_pid(hwnd, ctypes.byref(owner))
        if owner.value == pid and is_visible(hwnd):
            found.append(hwnd)
        return True

    enum_windows(check, 0)
    return found[0] if found else None


def wait_for(find, describe, process, seconds=20):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"{describe}: app exited {process.returncode}")
        item = find()
        if item:
            return item
        time.sleep(0.2)
    raise TimeoutError(describe)


def geometry():
    area = wintypes.RECT()
    if not system_parameters(0x0030, 0, ctypes.byref(area), 0):  # SPI_GETWORKAREA
        raise ctypes.WinError(ctypes.get_last_error())
    width = min(SIZE[0], area.right - area.left)
    height = min(SIZE[1], area.bottom - area.top)
    return (area.right - width, area.top, width, height)


def window_bounds(hwnd):
    rect = wintypes.RECT()
    if not get_rect(hwnd, ctypes.byref(rect)):
        raise ctypes.WinError(ctypes.get_last_error())
    return (rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top)


def verify_calendar(hwnd, process, expected, uia, automation):
    def find(name):
        root = automation.ElementFromHandle(hwnd)
        node = root.FindFirst(uia.TreeScope_Descendants,
                              automation.CreatePropertyCondition(uia.UIA_NamePropertyId, name))
        if node and not node.CurrentIsOffscreen:
            bounds = node.CurrentBoundingRectangle
            if bounds.right > bounds.left and bounds.bottom > bounds.top:
                return node
        return None

    button = wait_for(lambda: find("다음 달"), "visible next-month button", process)
    today = datetime.now(timezone(timedelta(hours=9)))
    month, year = today.month, today.year
    next_month, next_year = month % 12 + 1, year + (month == 12)

    def visible_month(year, month):
        return find(f"{year}년 {month}월") or find(f"{month}월")

    wait_for(lambda: visible_month(year, month), "initial calendar month", process)
    button.GetCurrentPattern(uia.UIA_InvokePatternId).QueryInterface(
        uia.IUIAutomationInvokePattern).Invoke()
    wait_for(lambda: visible_month(next_year, next_month), "month changed via UIA Invoke", process)
    if window_bounds(hwnd) != expected:
        raise RuntimeError(f"Window rectangle differs: {window_bounds(hwnd)} expected {expected}")

    # WebView2's compositor can return an empty PrintWindow bitmap.
    # Verify the visible title and day buttons through the accessibility tree.
    elements = automation.ElementFromHandle(hwnd).FindAll(
        uia.TreeScope_Descendants,
        automation.CreatePropertyCondition(uia.UIA_ControlTypePropertyId, uia.UIA_ButtonControlTypeId))
    prefix = f"{next_year}년 {next_month}월 "
    days = {node.CurrentName.split("일 ")[0] for node in
            (elements.GetElement(i) for i in range(elements.Length))
            if not node.CurrentIsOffscreen and node.CurrentName.startswith(prefix)}
    if len(days) < 14 or visible_month(year, month):
        raise RuntimeError(f"Unexpected visible days after navigation: {len(days)}")
    return {"month": [month, next_month], "visible_date_buttons": len(days)}


def metrics(host):
    browsers = [item for item in host.children(recursive=True)
                if item.name().lower() == "msedgewebview2.exe"]
    result = {}
    for item in [host, *browsers]:
        with item.oneshot():
            cpu = item.cpu_times()
            result[item.pid] = (cpu.user + cpu.system, item.memory_info().private)
    if not browsers:
        raise RuntimeError("No fixture WebView2 process found")
    return result


def idle_measure(host, duration, ensure_background):
    time.sleep(3)
    start = time.perf_counter()
    initial = metrics(host)
    samples = [initial]
    for index in range(1, duration + 1):
        time.sleep(max(0, start + index - time.perf_counter()))
        ensure_background()
        samples.append(metrics(host))
    elapsed = time.perf_counter() - start
    if any(sample.keys() != initial.keys() for sample in samples):
        raise RuntimeError(f"WebView2 process tree changed during sampling: "
                           f"{[len(sample) - 1 for sample in samples]}")
    return {
        "seconds": round(elapsed, 3),
        "host_cpu_ms": round((samples[-1][host.pid][0] - initial[host.pid][0]) * 1000, 3),
        "tree_cpu_ms": round(sum(sample[0] - initial[pid][0]
                                 for pid, sample in samples[-1].items()) * 1000, 3),
        "host_private_bytes_avg": round(sum(sample[host.pid][1] for sample in samples) / len(samples)),
        "tree_private_bytes_avg": round(sum(sum(item[1] for item in sample.values())
                                            for sample in samples) / len(samples)),
        "webview2_processes": len(initial) - 1,
        "memory_samples": len(samples),
    }


def compare_one(exe, local_data, data, layout, duration, uia, automation):
    env = {key: value for key, value in os.environ.items()
           if key.upper() != "CALENDAR_ORIGIN" and not key.upper().startswith("WEBVIEW2_")}
    env.update(LOCALAPPDATA=str(local_data), CALENDAR_DATA_FIXTURE=str(local_data))
    data.mkdir(parents=True)
    (data / "window.json").write_text(json.dumps(dict(zip(
        ["X", "Y", "Width", "Height", "Opacity"], (*layout, 88)))), encoding="utf-8")

    before = foreground()
    process = subprocess.Popen([exe], env=env, cwd=exe.parent, creationflags=NO_WINDOW)
    hwnd = None

    def ensure_background():
        current = foreground()
        pid = wintypes.DWORD()
        if current:
            get_pid(current, ctypes.byref(pid))
        if pid.value == process.pid:
            raise RuntimeError("Fixture took foreground focus")

    try:
        hwnd = wait_for(lambda: window_for(process.pid), "fixture window", process)
        ensure_background()
        # Prevent UI Automation's click from activating either test window.
        # Restore the original activation policy before sampling.
        no_activate = 0x08000000
        style = get_style(hwnd, -20)
        if not style or not set_style(hwnd, -20, style | no_activate):
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            render = verify_calendar(hwnd, process, layout, uia, automation)
        finally:
            if not set_style(hwnd, -20, style):
                raise ctypes.WinError(ctypes.get_last_error())
        ensure_background()
        print(json.dumps({"app": exe.name, "bounds": layout, "render": render,
                          "foreground_unchanged": before == foreground()}, ensure_ascii=False),
              flush=True)
        return idle_measure(psutil.Process(process.pid), duration, ensure_background)
    finally:
        if hwnd and process.poll() is None and window_for(process.pid) == hwnd:
            post(hwnd, 0x0010, 0, 0)  # WM_CLOSE
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.terminate()
            process.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rust_exe", type=Path)
    parser.add_argument("--seconds", type=int, default=16)
    args = parser.parse_args()
    if args.seconds < 15:
        parser.error("--seconds must be at least 15")
    rust_exe = args.rust_exe.resolve(strict=True)
    set_dpi_context(ctypes.c_void_p(-4))  # PER_MONITOR_AWARE_V2
    layout = geometry()
    uia = comtypes.client.GetModule("UIAutomationCore.dll")
    automation = comtypes.client.CreateObject(uia.CUIAutomation, interface=uia.IUIAutomation)
    assert_preview_available()

    temp_root = Path(tempfile.gettempdir()).resolve()
    scratch = Path(tempfile.mkdtemp(prefix="calendar-compare-")).resolve()
    if scratch.parent != temp_root:
        raise RuntimeError("Unexpected fixture directory")
    try:
        rust = scratch / "rust/shared-calendar.exe"
        rust.parent.mkdir()
        shutil.copyfile(rust_exe, rust)
        legacy = legacy_build(scratch)
        shutil.copytree(legacy.parent / "www", rust.parent / "www")
        (rust.parent / LOADER).parent.mkdir(parents=True)
        shutil.copyfile(legacy.parent / LOADER, rust.parent / LOADER)

        legacy_local = scratch / "legacy-data"
        legacy_result = compare_one(legacy, legacy_local,
                                    legacy_local / "SharedCalendar/Desktop",
                                    layout, args.seconds, uia, automation)
        print(json.dumps({"legacy_0.3": legacy_result}), flush=True)

        assert_preview_available()
        rust_local = scratch / "rust-data"
        rust_result = compare_one(rust, rust_local, rust_local / "SharedCalendar/Desktop/Preview",
                                  layout, args.seconds, uia, automation)
        print(json.dumps({"rust_0.4": rust_result}), flush=True)
    finally:
        # WebView2 can keep the fixture profile locked briefly after host exit.
        for attempt in range(20):
            try:
                shutil.rmtree(scratch)
                break
            except PermissionError:
                if attempt == 19:
                    raise
                time.sleep(0.3)


if __name__ == "__main__":
    main()
