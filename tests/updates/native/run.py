from pathlib import Path
import subprocess
import tempfile


HERE = Path(__file__).resolve().parent
PROJECT = HERE.parents[2]
VERSIONS = ("0.3.0", "0.3.1", "0.3.2")


def build(project, artifacts, version, *properties):
    subprocess.run([
        "dotnet", "build", project, f"-p:Version={version}", f"-p:ArtifactsPath={artifacts}",
        "--nologo", "--tl:off", *properties,
    ], check=True)


def main():
    with tempfile.TemporaryDirectory(prefix="shared-calendar-native-") as temp:
        scratch = Path(temp).resolve()
        if scratch.parent != Path(tempfile.gettempdir()).resolve():
            raise RuntimeError("Unexpected test artifact path.")
        outputs = []
        for version in VERSIONS:
            artifacts = scratch / f"fixture-{version}"
            build(HERE / "Fixture.csproj", artifacts, version)
            outputs.append(artifacts / "bin" / "Fixture" / "debug")

        result = subprocess.run([
            outputs[0] / "SharedCalendar.Desktop.exe", "--test", scratch, *outputs[1:],
        ], capture_output=True, text=True, encoding="utf-8", errors="replace",
            creationflags=subprocess.CREATE_NO_WINDOW)
        print(result.stdout, end="")
        if result.stderr:
            print(result.stderr, end="")
        result.check_returncode()
        pin = (scratch / "test-public-key.txt").read_text(encoding="ascii")
        build(PROJECT / "client" / "desktop" / "SharedCalendar.Desktop.csproj", scratch / "desktop",
              VERSIONS[0], f"-p:DesktopUpdatePublicKey={pin}")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        print(f"Native update check stopped with exit code {error.returncode & 0xffffffff}.")
        raise SystemExit(1)
