"""Exercise both launchers, real WebView2 and the signed bridge with disposable profiles."""
from pathlib import Path
import argparse
import os
import json
import ctypes as c
from ctypes import wintypes as w
import re
import base64
import hashlib
import shutil
import subprocess
import tempfile
import time
import psutil
import compare

ROOT = Path(__file__).resolve().parents[2]
ORIGIN = "https://preview.example"
EXE = "SharedCalendar.Desktop.exe"
HTML = """<!doctype html><meta charset="utf-8"><title>Calendar migration fixture</title>
<script type="module">
const send = (action, release, archive) => new Promise(resolve => {
  const id = crypto.randomUUID()
  function receive({data}) {
    if(data.id!==id) return
    chrome.webview.removeEventListener('message',receive)
    resolve(data)
  }
  chrome.webview.addEventListener('message',receive)
  chrome.webview.postMessage({type:'calendar-desktop',action,release,id,package:archive})
})
const note = path => chrome.webview.postMessage({fixture:'/'+path})
note('loaded')
window.onunhandledrejection=e=>note('error-'+e.reason)
const release = await (await fetch('/release.json')).json()
const current = window.calendarDesktopVersion
await note('version-'+current)
if(current === '0.7.3'){
  const check = await send('check', release)
  if(check.ok && check.version===null && localStorage.getItem('fixture')==='old') await note('complete')
} else if(current==='0.3.0'||current==='0.6.0'){
  localStorage.setItem('fixture','old')
  const invalid = {...release,signature:(release.signature[0]==='b'?'a':'b')+release.signature.slice(1)}
  const denied = await send('check',invalid)
  const check = await send('check',release)
  if(check.blocked) note('recovered')
  if(!denied.ok && check.ok && check.version==='0.7.3'){
    const bytes = new Uint8Array(await (await fetch('/update.bin')).arrayBuffer())
    let text=''
    for(let i=0; i<bytes.length; i+=16384) text+=String.fromCharCode(...bytes.subarray(i,i+16384))
    const archive = btoa(text)
    if(!(await send('stage',release,archive.slice(0,-4))).ok && (await send('stage',release,archive)).ok){
      await note('verified')
      await send('apply',release)
    }
  }
}
</script>"""


def change(file, old, new):
    content = file.read_text(encoding="utf-8-sig")
    assert content.count(old) == 1, old
    file.write_text(content.replace(old, new), encoding="utf-8")


def panel_updates(work, site):
    # Copy source web assets, then use the same signed archive and bridge as above.
    asset_map = (ROOT/"server/cloudflare/assets.mjs").read_text(encoding="utf-8")
    for url, path in re.findall(r"'(/[^']*)': '([^']+)'", asset_map):
        if url == "/":
            html = (ROOT/"client"/path).read_text(encoding="utf-8")
            html = html.replace('src="/access.mjs"', 'src="/migration-panel.mjs"')
            (site/"preview/index.html").write_text(html, encoding="utf-8")
        else:
            asset = site/url.lstrip("/")
            asset.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT/"client"/path, asset)
    (site/"release.json").rename(site/"desktop-release.json")
    shutil.copyfile(Path(__file__).with_name("migration-panel.mjs"), site/"migration-panel.mjs")

    assert compare.set_dpi_context(c.c_void_p(-4))
    get_class = compare.bind(compare.user, "GetClassNameW", c.c_int, w.HWND, w.LPWSTR, c.c_int)
    get_alpha = compare.bind(compare.user, "GetLayeredWindowAttributes", w.BOOL, w.HWND,
                             c.POINTER(w.DWORD), c.POINTER(c.c_ubyte), c.POINTER(w.DWORD))
    uia = compare.comtypes.client.GetModule("UIAutomationCore.dll")
    automation = compare.comtypes.client.CreateObject(uia.CUIAutomation, interface=uia.IUIAutomation)

    def calendar(process):
        descendants = {child.pid for child in psutil.Process(process.pid).children(recursive=True)}
        handles = []

        @compare.window_callback
        def find(hwnd, _):
            pid = w.DWORD()
            compare.get_pid(hwnd, c.byref(pid))
            if pid.value in descendants:
                name = c.create_unicode_buffer(128)
                get_class(hwnd, name, len(name))
                if name.value == "SharedCalendarRustWindow" and compare.is_visible(hwnd):
                    handles.append(hwnd)
            return True

        compare.enum_windows(find, 0)
        return handles[0] if handles else None

    def window_settings(hwnd):
        alpha = c.c_ubyte()
        assert get_alpha(hwnd, None, c.byref(alpha), None)
        return compare.window_bounds(hwnd), alpha.value

    def click_button(hwnd, button_id):
        root = automation.ElementFromHandle(hwnd)
        condition = automation.CreatePropertyCondition(uia.UIA_AutomationIdPropertyId, button_id)
        button = root.FindFirst(uia.TreeScope_Descendants, condition)
        if not button or button.CurrentIsOffscreen:
            return False
        assert button.CurrentIsEnabled
        button.GetCurrentPattern(uia.UIA_InvokePatternId).QueryInterface(uia.IUIAutomationInvokePattern).Invoke()
        return True

    for mode in ("manual", "automatic"):
        profile = work/(mode+"-panel")
        profile.mkdir()
        trace = profile/"trace"
        env = dict(os.environ, CALENDAR_ORIGIN=ORIGIN, LOCALAPPDATA=str(profile),
                   FIXTURE_SITE=str(site), FIXTURE_TRACE=str(trace))
        env.pop("CRASH_ONCE", None)
        geometry = compare.geometry()
        layout = dict(zip(("X", "Y", "Width", "Height", "Opacity"), (*geometry, 72)))
        record = profile/"SharedCalendar/Desktop/window.json"
        record.parent.mkdir(parents=True)
        record.write_text(json.dumps(layout), encoding="utf-8")

        def lines():
            return trace.read_text(encoding="utf-8").splitlines() if trace.exists() else []

        for preparing in (True, False):
            (site/"fixture-config.mjs").write_text(
                f"export const mode={json.dumps(mode)}, preparing={json.dumps(preparing)};", encoding="utf-8")
            trace.write_text("", encoding="utf-8")
            proc = subprocess.Popen([work/"rust"/EXE], cwd=work/"rust", env=env)
            try:
                compare.wait_for(lambda: "/calendar-0.6.0" in lines(), "rendered 0.6 fixture calendar", proc, 30)
                if preparing or mode == "manual":
                    old = compare.wait_for(lambda: calendar(proc), "visible 0.6 fixture", proc)
                    assert window_settings(old) == (geometry, 184)
                if not preparing:
                    if mode == "manual":
                        compare.wait_for(lambda: "/manual-ready" in lines(), "signed Windows update offered", proc)
                        assert "/calendar-0.7.3" not in lines()
                        compare.wait_for(lambda: click_button(old, "update-now"), "invoke Windows update button", proc)
                    compare.wait_for(lambda: "/calendar-0.7.3" in lines(), "rendered calendar after relaunch", proc, 40)
                    current = compare.wait_for(lambda: calendar(proc), "visible 0.7 fixture", proc)
                    assert window_settings(current) == (geometry, 184)
                    assert lines().index("/calendar-0.6.0") < lines().index("/calendar-0.7.3")
                    compare.wait_for(
                        lambda: len(list(profile.rglob("active.json"))) == 1, "0.7 release committed", proc)
                    if mode == "manual":
                        compare.wait_for(lambda: "/frame-custom" in lines(), "native frame saved", proc)
                        get_dc = compare.bind(compare.user, "GetDC", w.HDC, w.HWND)
                        release_dc = compare.bind(compare.user, "ReleaseDC", c.c_int, w.HWND, w.HDC)
                        pixel = compare.bind(c.WinDLL("gdi32"), "GetPixel", w.DWORD, w.HDC, c.c_int, c.c_int)
                        dpi = compare.bind(compare.user, "GetDpiForWindow", w.UINT, w.HWND)(current)

                        def matches(width, color):
                            edge = (width * dpi + 48) // 96
                            dc = get_dc(current)
                            try:
                                row = geometry[3] // 2
                                return (all(pixel(dc, x, row) == color for x in range(edge))
                                        and pixel(dc, edge, row) != color)
                            finally:
                                release_dc(current, dc)

                        compare.wait_for(lambda: matches(4, 0x2648A4), "4 DIP custom border", proc)
                        assert json.loads(record.read_text()) != layout
                        compare.wait_for(lambda: click_button(current, "desktop-frame-reset"), "reset frame", proc)
                        compare.wait_for(lambda: matches(2, 0x4B5824), "restored 2 DIP border", proc)
                assert compare.post(old if preparing else current, 0x0010, 0, 0)
                assert proc.wait(timeout=20) == 0
                assert json.loads(record.read_text()) == layout
                assert not any(line.startswith("/error-") for line in lines())
            finally:
                print(mode, "prepare" if preparing else "update", lines()[-20:], flush=True)
                if proc.poll() is None:
                    tree = psutil.Process(proc.pid)
                    for child in reversed(tree.children(recursive=True)):
                        if child.is_running():
                            child.kill()
                    proc.kill()
                    proc.wait()
        print(mode, "Windows 0.6.0 -> 0.7.3; same paired device, private entry visible, bounds and 72% opacity preserved", flush=True)


def test(work, panel_only=False):
    # Only the fixture builds redirect the origin to local files and use a private instance name.
    # The 0.3 WebView2 profile must be found unchanged by the native process.
    desktop = work / "client/desktop"
    native = work / "client/windows"
    desktop.mkdir(parents=True)
    for pattern in ("*.cs", "*.csproj", "calendar.ico"):
        for f in (ROOT / "client/desktop").glob(pattern):
            shutil.copyfile(f, desktop/f.name)
    shutil.copytree(ROOT/"client/windows", native, ignore=shutil.ignore_patterns("target"))
    shutil.copytree(ROOT/"tools/windows", work/"tools/windows")
    site = work/"site"
    (site/"preview").mkdir(parents=True)
    (site/"preview/index.html").write_text(HTML, encoding="utf-8")
    instance = "CalendarFixture." + work.name
    change(desktop/"Program.cs", "SharedCalendar.Desktop.{identity", instance+".{identity")
    change(desktop/"Program.cs", "Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)",
           'Environment.GetEnvironmentVariable("LOCALAPPDATA")!')
    project = desktop/"SharedCalendar.Desktop.csproj"
    xml = project.read_text(encoding="utf-8-sig")
    change(project, xml[xml.index("    <CalendarAsset"):xml.index("  </ItemGroup>",xml.index("    <CalendarAsset"))],"")
    change(desktop/"CalendarBrowser.cs", "view.CoreWebView2.Navigate(address.Start!.AbsoluteUri);",
           '''view.CoreWebView2.SetVirtualHostNameToFolderMapping("preview.example",
                Environment.GetEnvironmentVariable("FIXTURE_SITE")!, CoreWebView2HostResourceAccessKind.Deny);
            view.CoreWebView2.Navigate("https://preview.example/preview/index.html");''')
    change(desktop/"CalendarBrowser.cs", "core.Settings.AreHostObjectsAllowed = false;", r'''
            var trace=Environment.GetEnvironmentVariable("FIXTURE_TRACE")!;
            core.NavigationCompleted+=(_,e)=>File.AppendAllText(trace,"navigation "+e.HttpStatusCode+"\n");
            core.WebMessageReceived+=(_,e)=>{
                using var doc=System.Text.Json.JsonDocument.Parse(e.WebMessageAsJson);
                if(doc.RootElement.TryGetProperty("fixture",out var msg))File.AppendAllText(trace,msg.GetString()+"\n");
            };
            core.Settings.AreHostObjectsAllowed = false;''')
    change(native/"src/main.rs", "SharedCalendar.Desktop.{}", instance+".{}")
    # Simulate one crash immediately after readiness. The previous signed host must
    # return, flag this version for manual retry and preserve the profile.
    change(native/"src/main.rs", "SetEvent(event.0);", '''SetEvent(event.0);
        if VERSION=="0.7.3" && std::env::var_os("CRASH_ONCE").is_some()
            && std::fs::File::create_new(options.data.join("simulated-crash")).is_ok(){
            std::process::exit(7);
        }''')
    browser = native/"src/browser.rs"
    change(browser, 'if options.preview.is_some() {', 'if true {')
    change(browser, 'let preview = self.options.preview.as_deref();',
           'let site=std::path::PathBuf::from(std::env::var_os("FIXTURE_SITE").unwrap()); let preview=Some(site.as_path());')
    marker = 'fn receive_update(&self, core: &ICoreWebView2, request: String) {'
    change(browser, marker, marker + r'''
                if request.starts_with("{\"fixture\"") {
                    use std::io::Write;
                    let value:serde_json::Value=serde_json::from_str(&request).unwrap();
                    let path=value["fixture"].as_str().unwrap();
                    let mut log=std::fs::OpenOptions::new().create(true).append(true)
                        .open(std::env::var_os("FIXTURE_TRACE").unwrap()).unwrap();
                    writeln!(log,"{path}").unwrap();
                    if path=="/complete" || path=="/old-closed" { post(self.hwnd, WM_CLOSE, 0); }
                    return;
                }
                ''')

    def run(*args, **opts):
        subprocess.run(args, cwd=work, check=True, timeout=240, **opts)

    run("dotnet", "run", "--file", "tools/windows/release.cs", "--", "test",
        "https://calendar.invalid", "0.7.3", "--rust")
    target, = (work/"dist").glob("test-*")
    for name in ("release.json","update.bin"):
        shutil.copyfile(target/name, site/name)
    key=(target/"test-public-key.txt").read_text()
    if not panel_only:
        run("dotnet","publish",project,"-c","Release","-o","dotnet","-p:Version=0.3.0",
            "-p:DesktopUpdatePublicKey="+key)
    change(native/"Cargo.toml",'version = "0.7.3"', 'version = "0.6.0"')
    change(native/"Cargo.lock",'name = "shared-calendar"\nversion = "0.7.3"',
           'name = "shared-calendar"\nversion = "0.6.0"')
    run("cargo","build","--release","--locked","--manifest-path",native/"Cargo.toml",
        env=dict(os.environ,CALENDAR_UPDATE_PUBLIC_KEY=key))
    (work/"rust").mkdir()
    shutil.copyfile(Path(os.environ["CARGO_TARGET_DIR"])/"release/shared-calendar.exe",work/"rust"/EXE)
    shutil.copytree(target/"windows/runtimes",work/"rust/runtimes")
    if panel_only:
        panel_updates(work, site)
        return
    for mode, version in [("dotnet","0.3.0"),("rust","0.6.0")]:
        profile = work/(mode+"-profile")
        trace = profile/"trace"
        profile.mkdir()
        env=dict(os.environ,CALENDAR_ORIGIN=ORIGIN, LOCALAPPDATA=str(profile),
                 FIXTURE_SITE=str(site), FIXTURE_TRACE=str(trace))
        if mode=="rust":
            env["CRASH_ONCE"]="1"
        def launch():
            proc = subprocess.Popen([work/mode/EXE],cwd=work/mode,env=env)
            try:
                assert proc.wait(timeout=40)==0
            except subprocess.TimeoutExpired:
                tree=psutil.Process(proc.pid)
                for child in reversed(tree.children(recursive=True)):
                    if child.is_running():
                        child.kill()
                proc.kill()
                proc.wait()
                raise
            finally:
                if trace.exists():
                    print(mode,trace.read_text()[-500:],flush=True)
        launch()
        assert "/version-"+version in trace.read_text()
        assert "/verified" in trace.read_text() and "/complete" in trace.read_text()
        if mode=="rust":
            assert "/recovered" in trace.read_text() and trace.read_text().count("/verified")==2
        assert len(list(profile.rglob("active.json")))==1
        trace.write_text("")
        launch()
        assert "/complete" in trace.read_text() and "/version-"+version not in trace.read_text()
        print(mode,"-> 0.7.3: signature, truncation rejection, profile and relaunch OK")

    # A directory in place of the active record prevents the actual atomic replace.
    # Keep the candidate alive until the launcher stops it. Don't retry on fallback.
    profile = work/"write-failure"
    scope = hashlib.sha256(base64.b64decode(key)+b"preview.example:443").hexdigest()[:32].upper()
    blocked = profile/"SharedCalendar/Desktop/Updates"/scope/"active.json"
    blocked.mkdir(parents=True)
    trace = profile/"trace"
    env = dict(os.environ, CALENDAR_ORIGIN=ORIGIN, LOCALAPPDATA=str(profile),
               FIXTURE_SITE=str(site), FIXTURE_TRACE=str(trace))
    page = HTML.replace("note('complete')", "note('trial-open')")
    page = page.replace("if(check.blocked) note('recovered')",
                        "if(check.blocked) note('old-closed'); else")
    (site/"preview/index.html").write_text(page, encoding="utf-8")
    launch()
    lines = trace.read_text().splitlines()
    assert lines.count("/version-0.6.0")==2 and lines.index("/trial-open") < lines.index("/old-closed")
    assert blocked.is_dir() and not (blocked.parent/"pending.txt").exists()
    trace.write_text("")
    launch()
    lines = trace.read_text().splitlines()
    assert "/old-closed" in lines and "/version-0.7.3" not in lines
    print("Failed active.json commit: previous version restored and retained on relaunch")
    panel_updates(work, site)


if __name__=="__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--panel-only", action="store_true", help="run the Windows manual and automatic panel scenarios")
    args = parser.parse_args()
    scratch=tempfile.TemporaryDirectory(prefix="cal-migrate-")
    try:
        test(Path(scratch.name), panel_only=args.panel_only)
    finally:
        # WebView2 closes the profile lock asynchronously after a process exits.
        for attempt in range(40):
            try:
                scratch.cleanup()
                break
            except OSError as error:
                # WebView2 may write an EdgeSessions record during directory cleanup.
                if attempt == 39 or not (isinstance(error, PermissionError) or error.winerror == 145):
                    raise
                time.sleep(0.5)
