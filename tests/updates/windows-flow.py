"""Isolated Windows/WebView2 smoke test. No network, calendar profile or persistent key."""
from pathlib import Path
import os
import shutil
import subprocess
import sys
import tempfile
import time

root = Path(__file__).resolve().parents[2]
html = """<!doctype html><meta charset="utf-8">
<div id="notice"><span></span><button></button></div><main></main>
<script type="module">
import {mountUpdates,updatePanel,installGuide} from '/updates/panel.mjs'
const host = document.querySelector('main')
host.innerHTML = installGuide + updatePanel
const current = window.calendarDesktopVersion
const automatic = AUTOMATIC
if(current === '0.2.0' && !automatic) localStorage.setItem('calendar.autoUpdate','off')
mountUpdates(host, document.querySelector('#notice'), () => true)
const timer = setInterval(() => {
  const button = document.querySelector('#update-now')
  if(button.getAttribute('aria-busy') !== 'false') return
  if(current === '0.2.0' && !automatic && document.querySelector('#desktop-available').textContent === '0.3.0'){
    clearInterval(timer)
    if(localStorage.getItem('clicked')) { document.title = 'fixture-complete'; return }
    localStorage.setItem('clicked','1')
    button.click()
  } else if(current === '0.3.0' && document.querySelector('#auto-update').checked === automatic) {
    clearInterval(timer)
    document.title = 'fixture-complete'
  }
},100)
</script>"""

# Replace network transport in a disposable copy of the desktop project. The bridge,
# Windows launcher, package parser, signing code, web panel and handoff run unchanged.
transport = r"""
        var fixture = Environment.GetEnvironmentVariable("CALENDAR_FIXTURE")!;
        var deadline = new System.Windows.Forms.Timer { Interval = 20000 };
        var reason = "app-close";
        deadline.Tick += (_, _) => {
            reason = "timeout";
            deadline.Stop();
            Close();
        };
        FormClosing += (_, _) => {
            deadline.Dispose();
            File.AppendAllText(Path.Combine(fixture,"trace"), $"{Environment.ProcessId} {updater?.Version} {reason}\n");
        };
        deadline.Start();
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
            CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += (_, e) => {
            var path = new Uri(e.Request.Uri).AbsolutePath;
            var (file, mime) = path switch {
                "/" => ("index.html","text/html"),
                "/updates/panel.mjs" => ("panel.mjs","text/javascript"),
                "/updates/release.mjs" => ("release.mjs","text/javascript"),
                "/release.json" => ("web.json","application/json"),
                "/api/desktop/release" => ("release.json","application/json"),
                "/api/desktop/package" => ("update.bin","application/zip"),
                _ => ("","")
            };
            File.AppendAllText(Path.Combine(fixture,"trace"), $"{Environment.ProcessId} {updater?.Version} {path}\n");
            e.Response = file.Length == 0 ? environment.CreateWebResourceResponse(null,404,"Missing","")
                : environment.CreateWebResourceResponse(new MemoryStream(File.ReadAllBytes(Path.Combine(fixture,file))),
                    200, "OK", "Content-Type: " + mime + "\r\nCache-Control: no-store");
        };
        core.DocumentTitleChanged += (_, _) => {
            if (core.DocumentTitle != "fixture-complete") return;
            reason = "fixture-close";
            BeginInvoke(Close);
        };
"""

def replace(path, old, new):
    text = path.read_text(encoding="utf-8-sig")
    assert text.count(old) == 1, old
    path.write_text(text.replace(old, new), encoding="utf-8")


def smoke(scratch):
    app = scratch / "client/desktop"
    app.mkdir(parents=True)
    shutil.copytree(root / "client/windows", scratch / "client/windows", ignore=shutil.ignore_patterns("target"))
    for pattern in ("*.cs", "*.csproj", "calendar.ico"):
        for f in (root / "client/desktop").glob(pattern):
            shutil.copyfile(f, app / f.name)
    tools = scratch / "tools/windows"
    tools.mkdir(parents=True)
    for name in ("release.cs", "package.py", "worker.mjs"):
        shutil.copyfile(root / "tools/windows" / name, tools / name)
    project = app / "SharedCalendar.Desktop.csproj"
    xml = project.read_text(encoding="utf-8-sig")
    replace(project, xml[xml.index("    <CalendarAsset"):xml.index("  </ItemGroup>",xml.index("    <CalendarAsset"))], "")
    main = app / "Program.cs"
    replace(main, "Local\\SharedCalendar.Desktop.", "Local\\CalendarFixture." + scratch.name + ".")
    replace(main, "Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)",
            'Environment.GetEnvironmentVariable("CALENDAR_DATA_FIXTURE")!')
    replace(main, "updater: updater,", "enableTray: false, updater: updater,")
    replace(main, "_ = window.Handle;", "window.Location = new Point(-12000, -12000); _ = window.Handle;")
    marker = "core.Settings.AreHostObjectsAllowed = false;"
    replace(app / "CalendarBrowser.cs", marker, transport + marker)
    def run(*args, **opts):
        subprocess.run(args, cwd=scratch, check=True, timeout=90, **opts)
    run("dotnet", "run", "--file", "tools/windows/release.cs", "--", "test", "https://calendar.invalid", "0.3.0")
    target, = (scratch / "dist").glob("test-*")
    pin = (target / "test-public-key.txt").read_text()
    run("dotnet", "publish", project, "-c", "Release", "-o", "baseline",
        "-p:Version=0.2.0", "-p:DesktopUpdatePublicKey=" + pin)
    for name in ("panel.mjs","release.mjs"):
        shutil.copyfile(root / "client/updates" / name, target / name)
    (target / "web.json").write_text('{"version":"0.0.1","changes":[]}')
    automatic = "--auto" in sys.argv
    (target / "index.html").write_text(html.replace("AUTOMATIC", str(automatic).lower()),encoding="utf-8")
    trace = target / "trace"
    data = target if "--deep" in sys.argv else scratch
    env = dict(os.environ, CALENDAR_FIXTURE=str(target), CALENDAR_DATA_FIXTURE=str(data),
               CALENDAR_ORIGIN="https://calendar.invalid")
    try:
        run(scratch / "baseline/SharedCalendar.Desktop.exe", env=env)
        if "timeout" in trace.read_text():
            raise TimeoutError("WebView2 test deadline closed a window")
        if "0.3.0 fixture-close" in trace.read_text():
            run(scratch / "baseline/SharedCalendar.Desktop.exe", env=env)
    finally:
        if trace.exists():
            print(trace.read_text()[-1600:])
        # WebView2 finishes closing its profile after the last host exits.
        time.sleep(1)
    records = [line.split() for line in trace.read_text().splitlines()]
    if any(reason == "timeout" for _, _, reason in records):
        raise TimeoutError("WebView2 test deadline closed a window")
    downloads = [pid for pid, version, path in records if path == "/api/desktop/package" and version == "0.2.0"]
    assert [pid for pid, version, reason in records if version == "0.2.0" and reason == "app-close"] == downloads
    assert not any(version == "0.2.0" and reason == "fixture-close" for _, version, reason in records)
    ready = [pid for pid, version, path in records if path == "fixture-close" and version == "0.3.0"]
    assert len(downloads) == 1 and len(ready) == 2 and ready[0] != downloads[0]
    assert len(list((data / "SharedCalendar").rglob("active.json"))) == 1
    print("WebView2", "auto" if automatic else "button",
          "-> signed package -> new Windows process -> preference retained -> shortcut reopened")


if __name__ == "__main__":
    directory = tempfile.TemporaryDirectory(prefix="calendar-flow-")
    try:
        smoke(Path(directory.name))
    finally:
        for attempt in range(30):
            try:
                directory.cleanup()
                break
            except PermissionError:
                if attempt == 29:
                    raise
                time.sleep(0.4)
