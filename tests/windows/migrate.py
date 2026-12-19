"""Exercise both launchers, real WebView2 and the signed bridge with disposable profiles."""
from pathlib import Path
import os
import base64
import hashlib
import shutil
import subprocess
import tempfile
import time
import psutil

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
if(current === '0.4.0'){
  const check = await send('check', release)
  if(check.ok && check.version===null && localStorage.getItem('fixture')==='old') await note('complete')
} else if(current==='0.3.0'||current==='0.3.9'){
  localStorage.setItem('fixture','old')
  const invalid = {...release,signature:(release.signature[0]==='b'?'a':'b')+release.signature.slice(1)}
  const denied = await send('check',invalid)
  const check = await send('check',release)
  if(check.blocked) note('recovered')
  if(!denied.ok && check.ok && check.version==='0.4.0'){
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


def test(work):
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
        if VERSION=="0.4.0" && std::env::var_os("CRASH_ONCE").is_some()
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
        "https://calendar.invalid", "0.4.0", "--rust")
    target, = (work/"dist").glob("test-*")
    for name in ("release.json","update.bin"):
        shutil.copyfile(target/name, site/name)
    key=(target/"test-public-key.txt").read_text()
    run("dotnet","publish",project,"-c","Release","-o","dotnet","-p:Version=0.3.0",
        "-p:DesktopUpdatePublicKey="+key)
    change(native/"Cargo.toml",'version = "0.4.0"', 'version = "0.3.9"')
    change(native/"Cargo.lock",'name = "shared-calendar"\nversion = "0.4.0"',
           'name = "shared-calendar"\nversion = "0.3.9"')
    run("cargo","build","--release","--locked","--manifest-path",native/"Cargo.toml",
        env=dict(os.environ,CALENDAR_UPDATE_PUBLIC_KEY=key))
    (work/"rust").mkdir()
    shutil.copyfile(Path(os.environ["CARGO_TARGET_DIR"])/"release/shared-calendar.exe",work/"rust"/EXE)
    shutil.copytree(target/"windows/runtimes",work/"rust/runtimes")
    for mode, version in [("dotnet","0.3.0"),("rust","0.3.9")]:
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
        print(mode,"-> 0.4.0: signature, truncation rejection, profile and relaunch OK")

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
    assert lines.count("/version-0.3.9")==2 and lines.index("/trial-open") < lines.index("/old-closed")
    assert blocked.is_dir() and not (blocked.parent/"pending.txt").exists()
    trace.write_text("")
    launch()
    lines = trace.read_text().splitlines()
    assert "/old-closed" in lines and "/version-0.4.0" not in lines
    print("Failed active.json commit: previous version restored and retained on relaunch")


if __name__=="__main__":
    scratch=tempfile.TemporaryDirectory(prefix="cal-migrate-")
    try:
        test(Path(scratch.name))
    finally:
        # WebView2 closes the profile lock asynchronously after a process exits.
        for attempt in range(40):
            try:
                scratch.cleanup()
                break
            except PermissionError:
                if attempt==39:
                    raise
                time.sleep(0.5)
