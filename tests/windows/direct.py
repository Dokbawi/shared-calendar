"""Probe a real WebView2 popup gesture using a local site and no personal calendar."""
import ctypes as c
from ctypes import wintypes as w
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import psutil
from migrate import change, ROOT, ORIGIN, EXE

u = c.WinDLL("user32")
callback = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)


def window(parent, cls, pids):
    match = []

    @callback
    def visit(h, unused):
        pid = w.DWORD()
        u.GetWindowThreadProcessId(h, c.byref(pid))
        name = c.create_unicode_buffer(96)
        u.GetClassNameW(h, name, 96)
        if name.value == cls and pid.value in pids and u.IsWindowVisible(h):
            match.append(h)
        return True

    if parent:
        u.EnumChildWindows(parent, visit, 0)
    else:
        u.EnumWindows(visit, 0)
    return match[0] if match else None


def test(work, release):
    native = work / "client/windows"
    (work / "client/desktop").mkdir(parents=True)
    shutil.copyfile(ROOT / "client/desktop/calendar.ico", work / "client/desktop/calendar.ico")
    shutil.copytree(ROOT / "client/windows", native, ignore=shutil.ignore_patterns("target"))
    site = work / "site"
    (site / "preview").mkdir(parents=True)
    trace = work / "trace"
    (site / "preview/index.html").write_text("""<!doctype html><meta charset="utf-8">
<button style="position:fixed;inset:0">Import</button><script>
const ask=()=>window.open('/__calendar-task-import/'+crypto.randomUUID(),'_blank')
const note=fixture=>chrome.webview.postMessage({fixture})
chrome.webview.addEventListener('message',({data})=>{
  if(data.type==='calendar-import') note(data.ok && data.text==='fixture' ? 'imported' : data.error)
})
document.querySelector('button').onclick=e=>{ note(e.isTrusted?'trusted':'synthetic');ask() }
setTimeout(()=>{ask();note('ready')}, 550)
</script>""", encoding="utf8")
    change(native / "src/main.rs", "SharedCalendar.Desktop.{}", work.name + ".{}")
    browser = native / "src/browser.rs"
    change(browser, 'if options.preview.is_some() {', 'if true {')
    change(browser, 'let preview = self.options.preview.as_deref();',
           'let site=std::path::PathBuf::from(std::env::var_os("FIXTURE_SITE").unwrap()); let preview=Some(site.as_path());')
    marker = 'fn receive_update(&self, core: &ICoreWebView2, request: String) {'
    change(browser, marker, marker + r'''
        if request.starts_with("{\"fixture\""){
            use std::io::Write;
            let mut log=std::fs::OpenOptions::new().create(true).append(true)
                .open(std::env::var_os("FIXTURE_TRACE").unwrap()).unwrap();
            let msg:serde_json::Value=serde_json::from_str(&request).unwrap();
            writeln!(log,"{}",msg["fixture"].as_str().unwrap()).unwrap();
            return;
        }
    ''')
    reader = native / "src/calendar_task.rs"
    change(reader, "if !approve(options) {", "if options.origin != \"https://preview.example\" {")
    change(reader, "match query(target) {", 'match Ok::<String,&str>("fixture".to_string()) {')
    subprocess.run(["cargo", "build", "--release", "--locked", "--bin", "shared-calendar",
                    "--manifest-path", native / "Cargo.toml"], check=True, timeout=240,
                   env=dict(os.environ, CALENDAR_UPDATE_PUBLIC_KEY="AQID"))
    shutil.copyfile(Path(os.environ["CARGO_TARGET_DIR"]) / "release/shared-calendar.exe", work / EXE)
    (work / "runtimes/win-x64/native").mkdir(parents=True)
    loader = "runtimes/win-x64/native/WebView2Loader.dll"
    shutil.copyfile(release / "windows" / loader, work / loader)
    env = dict(os.environ, FIXTURE_TRACE=str(trace), FIXTURE_SITE=str(site), LOCALAPPDATA=str(work),
               CALENDAR_ORIGIN=ORIGIN, APPDATA=str(work))
    proc = psutil.Popen([work / EXE], cwd=work, env=env)
    hwnd = None
    try:
        for _ in range(240):
            if trace.exists() and "ready" in trace.read_text():
                break
            time.sleep(.1)
        time.sleep(.4)
        assert "imported" not in trace.read_text()
        ids = {proc.pid, *(p.pid for p in proc.children(recursive=True))}
        hwnd = window(None, "SharedCalendarRustWindow", ids)
        assert hwnd
        view = window(hwnd, "Chrome_RenderWidgetHostHWND", ids)
        assert view
        u.PostMessageW(hwnd, 6, 1, 0)  # Activate only the test window's internal input state.
        time.sleep(.25)
        for message, flag in [(0x200, 0), (0x201, 1), (0x202, 0)]:
            u.PostMessageW(view, message, flag, (80 << 16) | 80)
            time.sleep(.06)
        for _ in range(80):
            if "imported" in trace.read_text():
                break
            time.sleep(.1)
        events = trace.read_text().splitlines()
        print(events)
        assert events[-2:] == ["trusted", "imported"] and events.count("imported") == 1
    finally:
        if hwnd:
            u.PostMessageW(hwnd, 0x10, 0, 0)
        try:
            proc.wait(6)
        except psutil.TimeoutExpired:
            for child in reversed(proc.children(recursive=True)):
                child.terminate()
            proc.terminate()
            proc.wait(6)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="cal-direct-", ignore_cleanup_errors=True) as scratch:
        test(Path(scratch), Path(sys.argv[1]).resolve(strict=True))
