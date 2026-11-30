"""Exercise the installed Windows commands outside the build and install directories."""
import base64
import ctypes
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

cmake, build, configuration = sys.argv[1:]
source = Path(__file__).resolve().parents[2]
expected_version = (source / "VERSION").read_text().strip()
manifest = json.loads((source / "protocol/schemas/worker-protocol.json").read_bytes())

with tempfile.TemporaryDirectory(prefix="simplex cli ") as directory:
    root = Path(directory)
    stage = root / "stage"
    subprocess.run([cmake, "--install", build, "--config", configuration,
                    "--prefix", stage], check=True)
    prefix = root / "relocated 🐈"
    stage.rename(prefix)
    binary = prefix / "bin"
    launcher = binary / "simplex.exe"
    cwd = root / "caller"
    cwd.mkdir()
    env = dict(os.environ, PATH=str(Path(os.environ["SystemRoot"]) / "System32"),
               PYTHONUTF8="1")
    for key in list(env):
        if key.startswith("SIMPLEX_") and key.endswith("_SCHEMA_DIR"):
            del env[key]

    def run(*args, code=0):
        result = subprocess.run(args, cwd=cwd, env=env, capture_output=True,
                                encoding="utf-8", timeout=15)
        assert result.returncode == code, (args, result.returncode, result.stdout, result.stderr)
        return result

    for args in ([], ["-h"], ["--help"]):
        assert "simplex <command>" in run(launcher, *args).stdout
    assert run(launcher, "--version").stdout.strip() == expected_version
    assert run(launcher, "manage", "--version").stdout == run(binary / "simplex_manager.exe", "--version").stdout
    assert "Usage: simplex manage" in run(launcher, "manage", "--help").stdout

    def manage(message, expected_error=None):
        payload = base64.b64encode(json.dumps(message).encode()).decode()
        reply = json.loads(run(launcher, "manage", "--request", payload, code=1 if expected_error else 0).stdout)
        assert reply["request_id"] == message["request_id"], reply
        if expected_error:
            assert not reply["ok"] and reply["error"]["code"] == expected_error, reply
        else:
            assert reply["ok"], reply
            return reply["result"]

    request = {"version": 1, "request_id": "cli-review", "allocation_id": "cli-review",
               "directory": str(cwd / "allocation 🐈"), "operation": "prepare",
               "configuration": "persistence: {}\n"}
    parent = manage(request)
    assert parent["directory"] == request["directory"], parent
    short_path = ctypes.create_unicode_buffer(32768)
    length = ctypes.windll.kernel32.GetShortPathNameW(parent["directory"], short_path, len(short_path))
    assert 0 < length < len(short_path)
    if Path(short_path.value).name.lower() != Path(parent["directory"]).name.lower():
        assert Path(short_path.value).samefile(parent["directory"])
        manage(dict(request, operation="capture_startup", expected_revision=1, lifecycle_id="parent-run"))
        fork_source = dict(allocation_id=parent["allocation_id"], directory=short_path.value,
                           lifecycle_id="parent-run", revision=1)
        fork = dict(version=1, request_id="fork-test", allocation_id="child",
                    directory=str(cwd / "child"), operation="clean_fork", source=fork_source)
        child = manage(fork)
        published = dict(fork, source=dict(fork_source, directory=parent["directory"]))
        assert manage(published) == child
        manage(dict(request, operation="remove"))
        assert not Path(short_path.value).exists()
        assert manage(published) == child
        assert manage(fork) == child
        for path in (parent["directory"], short_path.value):
            manage(dict(fork, source=dict(fork_source, directory=path, lifecycle_id="other")), "conflict")
        manage(dict(fork, source=dict(fork_source, directory=str(cwd / "different parent"))), "conflict")
        manage(dict(fork, operation="remove"))
        for retry in (published, fork):
            manage(retry, "retired")
    else:
        print("No distinct NTFS short name for the parent; skipping short-name fork retries")
    bad_request = run(launcher, "manage", "--request", "invalid!", code=1)
    assert not json.loads(bad_request.stdout)["ok"]
    assert json.loads(run(launcher, "protocol").stdout) == manifest
    assert run(launcher, "protocol", "--hash").stdout.strip() == manifest["fingerprint"]
    assert "Usage:" in run(launcher, "protocol", "--help").stdout
    assert run(launcher, "protocol", "--hash", "", code=2).stderr
    assert run(launcher, 'unknown "option"', code=2).stderr

    # An installed schema takes precedence over the build-time fallback. Check
    # the file was actually opened even with the source tree on the same host.
    config = {"driver_model": "test", "providers": {"test": {
        "plugin": "deepseek", "model": "test", "endpoint": {"auth": {"scheme": "none"}}}},
        "client": {"endpoint": "ws://127.0.0.1:1/events"},
        "tools": {"intrinsic": ["process"]}, "persistence": {"enabled": False}}
    config_path = cwd / "relative startup 🐈.yaml"
    config_path.write_text(json.dumps(config), encoding="utf-8")
    schema = binary / "schemas/loop/context_statistic/config.yaml"
    original = schema.read_bytes()
    schema.write_text("[invalid", encoding="utf-8")
    bad = run(launcher, "run", "--session", "test", "--config", config_path.name, code=1)
    # The runner's TEMP can use an 8.3 alias while executable discovery
    # returns the long path. Match the diagnosed file by filesystem identity.
    diagnostic = re.search(r"^Worker: in (.+?) \(line ", bad.stderr, re.MULTILINE)
    assert diagnostic and Path(diagnostic[1]).samefile(schema), bad.stderr
    schema.write_bytes(original)

    # CTRL_BREAK_EVENT is scoped to the real worker's process group. Give the
    # test driver its own hidden console even when CTest runs without one.
    hidden = subprocess.STARTUPINFO()
    hidden.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    hidden.wShowWindow = subprocess.SW_HIDE
    for args in ([launcher, "run"], [binary / "simplex_worker.exe"]):
        check = subprocess.run([sys.executable, source / "core/test/test_worker_cli.py", *args],
                               cwd=cwd, env=env, startupinfo=hidden, capture_output=True,
                               encoding="utf-8", creationflags=subprocess.CREATE_NEW_CONSOLE, timeout=60)
        assert check.returncode == 0, (args, check.stdout, check.stderr)
