"""Run the Windows process tests against 5.1 and pinned, isolated PowerShell 7 ZIPs."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.request import urlopen
from zipfile import ZipFile

REPO = Path(__file__).resolve().parents[3]
SCHEMAS = REPO / "tools/intrinsic/toolsets/process/schemas"
# This official ZIP includes AppxManifest.xml and must work inside the Hub's Job.
HUB_VERSION = "7.3.0"
# Windows x64 ZIP digests from the respective PowerShell GitHub releases.
RELEASES = {
    HUB_VERSION: "b4f0089e44e8e66975be3d9968f320cd540d46f219415f3ec0c525bc1bf35974",
    "7.6.11": "6be9b24d7675e053209e4c7a388f01524d95c8eb083523b45ee40523d91a463a",
    "7.7.1": "8f4c3878c8da9a5a599c23294fd585ab3c4269a4ec140cf18b7904cdca132a48",
}


def extract(version, root, archive_dir):
    name = f"PowerShell-{version}-win-x64.zip"
    archive = (archive_dir or root) / name
    if not archive_dir:
        url = f"https://github.com/PowerShell/PowerShell/releases/download/v{version}/{name}"
        with urlopen(url, timeout=90) as response, archive.open("wb") as target:
            shutil.copyfileobj(response, target)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != RELEASES[version]:
        raise ValueError(f"Checksum mismatch for {name}")
    directory = root / f"版本 {version}"
    with ZipFile(archive) as package:
        package.extractall(directory)
    return directory / "pwsh.exe"


def check(build, version, archive_dir, hub_worker):
    print(f"Checking Windows run_command with PowerShell {version}", flush=True)
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp).resolve()
        schemas = shutil.copytree(SCHEMAS, root / "schemas")
        env = dict(os.environ, SIMPLEX_TEST_POWERSHELL_VERSION=version)
        env.pop("SIMPLEX_TEST_PWSH_EXECUTABLE", None)
        settings = {"mode": "powershell"}
        if version in RELEASES:
            path = extract(version, root, archive_dir)
            env["SIMPLEX_TEST_PWSH_EXECUTABLE"] = str(path)
            settings = {"mode": "pwsh", "executable": str(path)}
        declaration = schemas / "run_command.yaml"
        source = declaration.read_text(encoding="utf-8")
        default = "  windows_shell:\n    mode: auto"
        if source.count(default) != 1:
            raise ValueError("Expected a single packaged auto selection")
        source = source.replace(default, "  windows_shell: " + json.dumps(settings, ensure_ascii=False))
        declaration.write_text(source, encoding="utf-8")
        subprocess.run(["ctest", "--test-dir", build, "--output-on-failure", "--no-tests=error",
                        "-R", "^(windows_process_manager|test_windows_process_tools)$"],
                       env=dict(env, SIMPLEX_PROCESS_SCHEMA_DIR=str(schemas)), check=True)
        if hub_worker and version == HUB_VERSION:
            # Run before the temporary ZIP installation is removed. The Hub
            # test starts from the staged worker's own declarations.
            subprocess.run(["node", "--test", "test/e2e/windows-powershell.test.js"], cwd=REPO / "hub",
                           env=dict(env, SIMPLEX_WORKER_BIN=str(hub_worker.resolve()), SIMPLEX_E2E_REQUIRED="1"),
                           check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build", type=Path)
    parser.add_argument("--archive-dir", type=Path, help="Read the official ZIPs here instead of downloading")
    parser.add_argument("--hub-worker", type=Path, help="Also exercise this staged worker with the pinned 7.3 ZIP")
    args = parser.parse_args()
    for engine in ("5.1", *RELEASES):
        check(args.build, engine, args.archive_dir, args.hub_worker)
