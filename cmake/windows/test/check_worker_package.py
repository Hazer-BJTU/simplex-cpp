"""Verify the checksum, payload and runtime behavior of the Windows test archive."""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "core/test"))
from worker_lifecycle_fixture import worker_services, worker_test_environment


def check_payload(root):
    info = json.loads((root / "BUILD-INFO.json").read_bytes())
    required = ["LICENSE", "README.md", "third_party_licenses/openssl/LICENSE",
                "share/simplex/protocol/worker-protocol.json", "bin/config.example.yaml",
                "bin/prompts/default.yaml", "bin/prompts/operations/compact.yaml",
                "bin/schemas/process/skill.yaml", "bin/simplex.exe", "bin/simplex_worker.exe",
                "bin/simplex_manager.exe", "bin/plugins/llm/libllm_deepseek.dll",
                "bin/plugins/tools/tools_extension_noop.dll", "bin/plugins/loop/loop_extension_noop.dll"]
    for name in required:
        if not (root / name).is_file() or not (root / name).stat().st_size:
            raise ValueError(f"Missing packaged file: {name}")
    binaries = sorted(p.relative_to(root).as_posix() for p in (root / "bin").rglob("*")
                      if p.suffix.lower() in {".dll", ".exe"})
    if binaries != info["binaries"] or root.name != f'simplex-worker-v{info["version"]}-windows-x86_64-msvc':
        raise ValueError("Build information does not match the archive")
    # Resolve each DLL with only the package bin/ and Windows system directory.
    # Retain the handles until this check finishes. A provider skipped during
    # discovery must still pass the Windows loader here.
    with os.add_dll_directory(str(root / "bin")):
        modules = [ctypes.WinDLL(str(root / name), winmode=0x400 | 0x800)
                   for name in binaries if name.lower().endswith(".dll")]
        if not modules:
            raise ValueError("Missing packaged DLLs")
    return info


def run_archive(archive):
    match = re.fullmatch(r"(simplex-worker-v\d+\.\d+\.\d+-windows-x86_64-msvc)\.tar\.gz", archive.name)
    if not match:
        raise ValueError("Expected a Windows x64 MSVC worker archive")
    with archive.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    sums = (archive.parent / "SHA256SUMS").read_text(encoding="ascii").splitlines()
    if [s for s in sums if s.endswith("  " + archive.name)] != [digest + "  " + archive.name]:
        raise ValueError("Worker archive checksum mismatch")

    with tempfile.TemporaryDirectory(prefix="Simplex package ") as directory:
        temp = Path(directory)
        relocated = temp / "installed worker 🐈"
        with tarfile.open(archive, "r:gz") as bundle:
            for member in bundle.getmembers():
                parts = member.name.split("/")
                if (parts[0] != match[1] or any(not re.fullmatch(r"[\w.-]+", part) or part in (".", "..")
                                               for part in parts) or not (member.isdir() or member.isfile())):
                    raise ValueError(f"Unexpected worker package entry: {member.name}")
            bundle.extractall(relocated, filter="data")
        root = relocated / match[1]
        # The loaded images must be released before deleting the temporary tree.
        subprocess.run([sys.executable, __file__, "--load-dlls", root], check=True)
        launcher = root / "bin/simplex.exe"
        env = worker_test_environment()
        env["PATH"] = str(Path(os.environ["SystemRoot"]) / "System32")
        cwd = temp / "caller"
        cwd.mkdir()
        def run(*args):
            return subprocess.check_output(args, cwd=cwd, env=env, encoding="utf-8", timeout=20)
        version = json.loads((root / "BUILD-INFO.json").read_bytes())["version"]
        for exe in ("simplex.exe", "simplex_worker.exe", "simplex_manager.exe"):
            assert run(root / "bin" / exe, "--version").strip() == version
        assert "Usage: simplex manage" in run(launcher, "manage", "--help")
        with worker_services() as (peers, config):
            config["plugins"] = {"extensions": {"tools": {"enable": [{"name": "noop_toolset"}]},
                                                "loop_hooks": {"enable": [{"name": "noop_hook"}]}}}
            config["persistence"] = {"enabled": True, "backend": "sqlite", "directory": str(cwd / "data")}
            config_path = cwd / "worker.json"
            config_path.write_text(json.dumps(config), encoding="utf-8")
            with tempfile.TemporaryFile() as log, subprocess.Popen(
                    [launcher, "run", "--config", config_path, "--session", "package-check"],
                    cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT) as child:
                try:
                    peer = peers.get(timeout=15)
                    assert peer.wait("ready")["session_id"] == "package-check"
                    assert peer.run("noop_probe", {}) == "noop"
                    peer.stop()
                    assert child.wait(timeout=10) == 0
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.wait(timeout=10)
                    if child.returncode:
                        log.seek(0)
                        print(log.read().decode("utf-8", errors="replace"), file=sys.stderr)
        print(f"Verified {archive.name} ({digest}): relocated CLI, SQLite worker and dynamic noop_probe")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--load-dlls", action="store_true")
    parser.add_argument("path", type=Path)
    args = parser.parse_args()
    ctypes.windll.kernel32.SetErrorMode(0x0001 | 0x0002 | 0x8000)
    if args.load_dlls:
        check_payload(args.path.resolve())
    else:
        run_archive(args.path.resolve())
