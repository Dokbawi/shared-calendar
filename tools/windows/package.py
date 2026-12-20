import argparse
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZipFile


APP_FILES = (
    "SharedCalendar.Desktop.exe",
    "SharedCalendar.Desktop.dll",
    "SharedCalendar.Desktop.deps.json",
    "SharedCalendar.Desktop.runtimeconfig.json",
    "Microsoft.Web.WebView2.Core.dll",
    "Microsoft.Web.WebView2.WinForms.dll",
    "runtimes/win-x64/native/WebView2Loader.dll",
    "runtimes/win-x86/native/WebView2Loader.dll",
    "runtimes/win-arm64/native/WebView2Loader.dll",
)

README = """둘이 쓰는 달력 Windows 실행 안내

1. ZIP 파일을 우클릭해서 ‘모두 압축 풀기’를 선택하세요.
2. 압축을 푼 폴더에서 Start-Calendar.cmd를 두 번 클릭하세요.
3. 소유자가 따로 보낸 HTTPS 달력 주소만 입력하세요. 초대 링크는 여기에 넣지 마세요.
4. 처음 연결하는 기기라면 달력이 열린 뒤 초대 링크를 넣고 승인을 받으세요.

실행기는 주소를 저장하지 않습니다. 완전히 종료한 뒤 다시 열 때 주소가 필요합니다.

자주 쓰려면 Start-Calendar.cmd의 바로가기를 바탕 화면에 만드세요.
폴더 안의 실행 파일과 DLL은 같은 위치에 두세요.

실행에 필요한 런타임
- .NET Desktop Runtime 10 Windows x64
  https://dotnet.microsoft.com/ko-kr/download/dotnet/10.0
- Microsoft Edge WebView2 Evergreen Runtime
  https://developer.microsoft.com/ko-kr/microsoft-edge/webview2/

업데이트
- 새 달력 기능이 나오면 기기 설정에서 업데이트를 확인하세요.
- 설정에 Windows 프로그램 버전이 보이면 업데이트 버튼으로 설치와 재시작까지 진행합니다.
- 자동 업데이트를 켜면 입력과 저장이 끝난 뒤 적용합니다.
- 프로그램 버전이 표시되지 않는 구형 앱은 종료한 뒤 새 ZIP을 별도 폴더에 풀고 Start-Calendar.cmd를 실행하세요.
"""


def validate_origin(value):
    # The build origin is used only to check the archive for accidental disclosure.
    label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    pattern = rf"https://{label}(?:\.{label})*(?::[0-9]{{1,5}})?/?"
    error = "Use an HTTPS calendar origin with no path, query, credentials, or fragment."
    if not re.fullmatch(pattern, value, re.ASCII | re.IGNORECASE):
        raise argparse.ArgumentTypeError(error)
    try:
        url = urlsplit(value)
        if url.port == 0:
            raise ValueError
    except ValueError:
        raise argparse.ArgumentTypeError(error) from None
    return f"https://{url.netloc.lower()}"


def check_path(path):
    if path.is_symlink() or path.is_junction():
        raise ValueError(f"Package path is a link: {path.name}")
    return path


def check_archive(path, origin):
    host = urlsplit(validate_origin(origin)).hostname
    needles = [host.encode(enc) for enc in ("ascii", "utf-16le", "utf-16be")]
    with ZipFile(path) as archive:
        for entry in archive.infolist():
            data = archive.read(entry).lower()
            if host in entry.filename.lower() or any(token in data for token in needles):
                raise ValueError("Build host found in package. Distribution stopped.")


def make_package(dist, origin, *, update=False, rust=False):
    check_path(dist)
    source = check_path(dist / "windows")
    output = check_path(dist / "install")
    package = check_path(output / "SharedCalendar-Windows.zip")
    files = ("SharedCalendar.Desktop.exe", "runtimes/win-x64/native/WebView2Loader.dll",
             "CalendarStart.exe") if rust else APP_FILES
    for name in set(files).union(APP_FILES if update else ()):
        path = source / name
        for parent in path.parents:
            if parent == source:
                break
            check_path(parent)
        if not check_path(path).is_file():
            raise ValueError(f"Build output is missing: {name}")

    launcher = '@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\nset "CALENDAR_ORIGIN="\r\n'
    if rust:
        launcher += 'start "" "%~dp0CalendarStart.exe"\r\n'
    else:
        # Legacy .NET builds read into the environment, never expand user input in a command.
        launcher += ('set /p "CALENDAR_ORIGIN=HTTPS calendar address: "\r\n'
                     'if not defined CALENDAR_ORIGIN exit /b 1\r\n'
                     'start "" "%~dp0SharedCalendar.Desktop.exe"\r\n')
    output.mkdir(exist_ok=True)
    with NamedTemporaryFile(dir=output, prefix=".package-", suffix=".tmp", delete=False) as temporary:
        temporary_path = Path(temporary.name)
        try:
            if update:
                # Keep the exact entry set expected by the original 0.3 launcher.
                with ZipFile(dist / "update.bin", "x", ZIP_DEFLATED) as archive:
                    for name in APP_FILES:
                        archive.write(source / name, name)
                check_archive(dist / "update.bin", origin)
            instructions = README
            if rust:
                instructions = README[:README.index("- .NET Desktop")] + README[README.index("- Microsoft Edge"):]
                instructions = instructions.replace("실행에 필요한 런타임", "Windows x64 실행에 필요한 런타임")
            with ZipFile(temporary, "w", ZIP_DEFLATED) as archive:
                for name in files:
                    archive.write(source / name, name)
                archive.writestr("Start-Calendar.cmd", launcher.encode("ascii"))
                archive.writestr("README.txt", instructions.replace("\n", "\r\n").encode("utf-8-sig"))
            temporary.close()
            check_archive(temporary_path, origin)
            os.replace(temporary_path, package)
        finally:
            temporary.close()
            temporary_path.unlink(missing_ok=True)
    return package


def main():
    parser = argparse.ArgumentParser(description="Package the existing Windows build for a calendar server.")
    parser.add_argument("--origin", "-Origin", required=True, type=validate_origin)
    parser.add_argument("--release", type=Path, help="Build in a versioned directory inside dist")
    parser.add_argument("--runtime", choices=("dotnet", "rust"), default="dotnet")
    args = parser.parse_args()
    project = Path(__file__).resolve().parents[2]
    try:
        dist = check_path(project / "dist")
        if args.release:
            if args.release.parent.resolve() != dist.resolve():
                parser.error("Use a direct child of dist for a release.")
            dist = args.release
        print(make_package(dist, args.origin, update=bool(args.release), rust=args.runtime=="rust"))
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
