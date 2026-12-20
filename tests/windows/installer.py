"""Package the same files for two origins. Neither may reach the public ZIP."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools/windows"))
from package import APP_FILES, make_package


def check(root):
    files = set(APP_FILES) | {"CalendarStart.exe"}
    for name in files:
        path = root / "windows" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"fixture")

    launchers = []
    for native in (False, True):
        contents = []
        for origin in ("https://alpha.invalid", "https://beta.invalid:443"):
            path = make_package(root, origin, rust=native)
            with ZipFile(path) as z:
                contents.append({name: z.read(name) for name in z.namelist()})
        assert contents[0] == contents[1]
        assert b".invalid" not in b"".join(contents[0].values())
        assert b"CalendarStart.exe" in contents[0]["Start-Calendar.cmd"]
        assert "CalendarStart.exe" in contents[0]
        launchers.append(contents[0]["Start-Calendar.cmd"])
    assert launchers[0] == launchers[1]

    clean = path.read_bytes()
    for encoding in ("ascii", "utf-16le", "utf-16be"):
        (root / "windows/CalendarStart.exe").write_bytes("ALPHA.invalid".encode(encoding))
        try:
            make_package(root, "https://alpha.invalid", rust=True)
        except ValueError as error:
            assert "Build host found" in str(error)
        else:
            raise AssertionError("Installer included a private hostname")
        assert path.read_bytes() == clean


if __name__ == "__main__":
    with TemporaryDirectory() as folder:
        check(Path(folder))
    print("No origin in either installer. Embedded host rejected, last good ZIP preserved.")
