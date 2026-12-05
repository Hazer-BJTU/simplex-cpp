"""Check worker CLI parsing and local shutdown without model requests or tool invocation."""
import json
import os
import pathlib
import signal
import socket
import subprocess
import sys
import tempfile

worker = str(pathlib.Path(sys.argv[1]).resolve())
command = [worker, *sys.argv[2:]]
expected_version = (pathlib.Path(__file__).resolve().parents[2] / "VERSION").read_text().strip()


def invoke(*arguments):
    return subprocess.run(
        [*command, *arguments], capture_output=True, encoding="utf-8", timeout=10
    )


for flag in ("--help", "-h"):
    result = invoke(flag)
    assert result.returncode == 0, result.stderr
    for option in ("--config", "--session", "--threads", "--version"):
        assert option in result.stdout, result.stdout

# A version query needs neither a session nor a readable configuration. Check
# exact output so installers can parse it without stripping banners or logs.
for arguments in (("--version",), ("--version", "--config", "/missing/config.yaml")):
    result = invoke(*arguments)
    assert result.returncode == 0, result.stderr
    assert result.stdout == expected_version + "\n", result.stdout
    assert result.stderr == "", result.stderr

result = invoke("--help", "--version")
assert result.returncode == 0, result.stderr
assert "Usage:" in result.stdout, result.stdout

if sys.argv[2:] == ["run"]:
    result = subprocess.run(
        [worker, "--version"], capture_output=True, text=True, timeout=10
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout == expected_version + "\n", result.stdout
    assert result.stderr == "", result.stderr

# Close the read end before spawning: the first write deterministically fails,
# unlike a race with `head`. Python restores SIGPIPE to its default disposition.
if os.name == "posix":
    checks = [([*command, "--version"], "stdout"),
              ([*command, "--help"], "stdout"),
              ([*command, "--unknown"], "stderr")]
    if sys.argv[2:] == ["run"]:
        checks.append(([worker, "--version"], "stdout"))
    for arguments, destination in checks:
        read_fd, write_fd = os.pipe()
        os.close(read_fd)
        try:
            outputs = {"stdout": subprocess.PIPE, "stderr": subprocess.PIPE}
            outputs[destination] = write_fd
            result = subprocess.run(arguments, **outputs, timeout=10,
                                    restore_signals=True)
        finally:
            os.close(write_fd)
        assert result.returncode == 1, (arguments, result.returncode)

for value in ("0", "-1", "1.5", "abc", "999999999999999999999"):
    result = invoke("--session", "demo", "--threads", value)
    assert result.returncode != 0
    assert "threads" in result.stderr, result.stderr

for arguments in (("--unknown",), ("--version", "--unknown"),
                  ("--threads",), ("--threads", "2")):
    result = invoke(*arguments)
    assert result.returncode != 0, arguments

# Valid options must reach configuration loading. A missing file deliberately
# stops startup before any network access, regardless of the thread count.
with tempfile.TemporaryDirectory() as directory:
    missing = str(pathlib.Path(directory) / "missing.yaml")
    for arguments in (
        ("--config", missing, "--session", "demo"),
        ("-c", missing, "-s", "demo", "-t", "4"),
        (f"--config={missing}", "--session=demo", "--threads=2"),
    ):
        result = invoke(*arguments)
        assert result.returncode != 0
        # Windows path resolution can expand an 8.3 alias in the parent of
        # the missing file. Both spellings identify the requested configuration.
        assert missing in result.stderr or str(pathlib.Path(missing).resolve()) in result.stderr, result.stderr

# Exercise the real entry point with one and four executor threads. A loopback
# peer holds the HTTP upgrade open; no payload, model request or tool is run.
# SIGTERM must cancel the pending connection and join all execution threads.
for count in (1, 4):
    with tempfile.TemporaryDirectory() as directory, socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        listener.settimeout(10)
        port = listener.getsockname()[1]
        config = {
            "driver_model": "fixture",
            "providers": {"fixture": {
                "plugin": "deepseek", "model": "fixture",
                "endpoint": {"base_url": f"http://127.0.0.1:{port}",
                             "auth": {"scheme": "none"}},
            }},
            "client": {"endpoint": f"ws://127.0.0.1:{port}/events"},
            "persistence": {"enabled": False},
        }
        path = pathlib.Path(directory) / "startup config 🐈.yaml"
        path.write_text(json.dumps(config))
        process = subprocess.Popen(
            [*command, "--config", str(path), "--session", "cli-test",
             "--threads", str(count)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf-8",
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0,
        )
        try:
            connection, _ = listener.accept()
            with connection:
                connection.settimeout(10)
                assert connection.recv(4096), "Worker did not send an upgrade request"
                process.send_signal(signal.CTRL_BREAK_EVENT if os.name == "nt" else signal.SIGTERM)
                stdout, stderr = process.communicate(timeout=10)
                assert process.returncode == 0, (stdout, stderr)
        finally:
            if process.poll() is None:
                process.kill()
            process.communicate(timeout=10)
