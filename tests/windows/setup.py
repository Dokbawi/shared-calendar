"""Exercise setup, reinstall and removal with disposable names in the current user profile."""
from pathlib import Path
import ctypes
import os
import subprocess
import sys
import tempfile
import time
import uuid
import winreg

release = Path(sys.argv[1]).resolve(strict=True)
name = "CalendarFixture" + uuid.uuid4().hex
run = r"Software\Microsoft\Windows\CurrentVersion\Run"
uninstall = rf"Software\Microsoft\Windows\CurrentVersion\Uninstall\{name}"
app = Path(os.environ["LOCALAPPDATA"]) / "Programs" / name / "app"
assert not app.exists()


def read(key, field):
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key) as handle:
            return winreg.QueryValueEx(handle, field)[0]
    except FileNotFoundError:
        return None


def invoke(exe, *args):
    subprocess.run([exe, *args], check=True, timeout=40)


with tempfile.TemporaryDirectory() as raw:
    tmp = Path(raw)
    setup = tmp / "CalendarFixture.exe"
    source = Path("tools/windows/setup.nsi").read_text(encoding="utf8")
    source = source.replace('!define ID "SharedCalendar"', f'!define ID "{name}"')
    source = source.replace('!define APP "둘이 쓰는 달력"', f'!define APP "{name}"')
    source = source.replace(r'OutFile "${RELEASE}\install\SharedCalendar-Windows-Setup.exe"', f'OutFile "{setup}"')
    assert f'!define ID "{name}"' in source and f'!define APP "{name}"' in source
    assert f'OutFile "{setup}"' in source and read(run, name) is None
    script = tmp / "test.nsi"
    script.write_text(source, encoding="utf8")
    invoke("makensis.exe", "/V2", "/INPUTCHARSET", "UTF8", f"/DRELEASE={release}", "/DVERSION=0.7.0", script)
    invoke(setup, "/S")
    command = f'"{app / "CalendarStart.exe"}" --startup'
    assert read(run, name) == command and read(uninstall, "InstallLocation") == str(app)
    for binary in ("CalendarStart.exe", "SharedCalendar.Desktop.exe", "runtimes/win-x64/native/WebView2Loader.dll"):
        assert (app / binary).read_bytes() == (release / "windows" / binary).read_bytes()
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, run, 0, winreg.KEY_SET_VALUE) as key:
        winreg.DeleteValue(key, name)
    invoke(setup, "/S")
    assert read(run, name) is None
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, run, 0, winreg.KEY_SET_VALUE) as key:
        winreg.SetValueEx(key, name, 0, winreg.REG_SZ, command)

    # Keep the launcher mapped while the settings dialog is open. Run the uninstaller
    # directly so the test can observe its own exit code instead of a bootstrapper's.
    si = subprocess.STARTUPINFO()
    si.dwFlags = subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 4  # SW_SHOWNOACTIVATE
    with subprocess.Popen([app / "CalendarStart.exe", "--settings"], startupinfo=si,
                          env=dict(os.environ, LOCALAPPDATA=raw)) as process:
        user = ctypes.windll.user32
        handles = []

        @ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_ssize_t)
        def find(hwnd, _):
            pid = ctypes.c_ulong()
            user.GetWindowThreadProcessId(ctypes.c_void_p(hwnd), ctypes.byref(pid))
            if pid.value == process.pid and user.GetDlgItem(ctypes.c_void_p(hwnd), 1001):
                handles.append(hwnd)
            return 1

        try:
            for _ in range(50):
                user.EnumWindows(find, 0)
                if handles:
                    break
                time.sleep(.05)
            assert handles
            result = subprocess.run([app / "Uninstall.exe", "/S", f"_?={app}"], timeout=12)
            assert result.returncode != 0 and read(run, name) == command
            assert read(uninstall, "InstallLocation") == str(app)
            assert all((app / item).is_file() for item in
                       ("CalendarStart.exe", "SharedCalendar.Desktop.exe", "Uninstall.exe"))
        finally:
            if handles:
                user.PostMessageW(ctypes.c_void_p(handles[0]), 0x10, 0, 0)
            else:
                process.terminate()
            process.wait(timeout=8)

    def remove():
        invoke(app / "Uninstall.exe", "/S")
        for _ in range(100):
            if not app.exists():
                break
            time.sleep(.1)
        assert not app.exists() and read(run, name) is None and read(uninstall, "InstallLocation") is None

    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, run, 0, winreg.KEY_SET_VALUE) as key:
        winreg.DeleteValue(key, name)
    remove()
    invoke(setup, "/S")
    assert read(run, name) is None
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, run, 0, winreg.KEY_SET_VALUE) as key:
        winreg.SetValueEx(key, name, 0, winreg.REG_SZ, command)
    remove()
    assert read(rf"Software\{name}", "StartupDisabled") is None
    print("Default startup, settings lock, opt-out across repair and reinstall, uninstall OK.")
