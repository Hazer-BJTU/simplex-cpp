"""Run a managed worker twice and inspect the model conversation across restart."""
from contextlib import contextmanager
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from worker_lifecycle_fixture import manage_request, worker_services, worker_test_environment


@contextmanager
def running_worker(launcher, config_path, session, cwd, peers, env):
    with tempfile.TemporaryFile() as log:
        process = subprocess.Popen(
            [launcher, "run", "--session", session, "--config", config_path],
            cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT,
        )
        try:
            peer = peers.get(timeout=15)
            ready = peer.wait("ready")
            assert ready["session_id"] == session and ready["worker_id"], ready
            yield peer, ready["worker_id"]
            peer.stop()
            assert process.wait(timeout=10) == 0, process.returncode
        except BaseException:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=10)
            log.seek(0)
            print(log.read().decode("utf-8", errors="replace"), file=sys.stderr)
            raise


launcher = Path(sys.argv[1]).resolve(strict=True)
requests = []
with tempfile.TemporaryDirectory(prefix="simplex managed ") as directory, \
        worker_services(observe_request=requests.append) as (peers, config):
    cwd = Path(directory)
    env = worker_test_environment()
    # Both the model and Hub use plaintext loopback in this fixture.
    env["SSL_CERT_FILE"] = str(cwd / "absent-ca.pem")
    allocation = cwd / "worker 🐈"
    session = "managed-lifecycle"
    config["persistence"] = {"backend": "sqlite", "restore": "if_present"}
    config["tools"] = {"intrinsic": ["process"]}

    def manage(operation, expected_error=None, **fields):
        request = dict(version=1, request_id=operation, allocation_id="local",
                       directory=str(allocation), operation=operation, **fields)
        return manage_request(launcher, request, expected_error, cwd=cwd, env=env)

    prepared = manage("prepare", configuration=json.dumps(config))
    assert prepared["status"] == "ready" and prepared["directory"] == str(allocation), prepared
    config_path = prepared["config_path"]

    # Only the child can supply the UUID. The user's prompt and the tool
    # arguments contain its generation code, never the value it produces.
    spawn = {"executable": sys.executable, "arguments": ["-c", "import uuid; print('child-' + uuid.uuid4().hex)"],
             "tty": False, "expected_runtime_milliseconds": 5000}
    with running_worker(launcher, config_path, session, cwd, peers, env) as (peer, first_worker):
        inspected = manage("inspect")
        assert inspected == prepared, inspected
        # Prepare takes the allocation lease without consulting the legacy
        # session.lock that also fences remove.
        manage("prepare", "busy", configuration=json.dumps(config))
        manage("remove", "busy")
        output = peer.run("spawn_process", spawn)
        marker = re.search(r"^child-[0-9a-f]{32}\r?$", output, re.MULTILINE)
        assert marker and "[[exit_code]]: 0" in output and "[[tty]]: false" in output, output
        token = marker.group().strip()
        original_exchange = requests[-1]["messages"][-2:]
        assistant, tool = original_exchange
        assert assistant["role"] == "assistant" and tool["role"] == "tool", original_exchange
        call, = assistant["tool_calls"]
        assert call["function"]["name"] == "spawn_process" and call["id"], call
        assert tool["tool_call_id"] == call["id"] and token in tool["content"], tool

    snapshot = manage("read_state")
    assert snapshot["backend"] == "sqlite", snapshot["backend"]
    state = snapshot["state"]
    assert state and state["meta"]["session_id"] == session, state
    turn, = state["turns"]
    saved_result, = [item["invoke_return"] for step in turn["agent_loop_step"]
                     for item in step.get("invoke_returns", [])]
    assert saved_result["query"]["id"] == call["id"], saved_result["query"]
    assert token in saved_result["output"]["raw"], saved_result["output"]
    # All requests from the first worker have settled and its process has exited.
    requests.clear()
    with running_worker(launcher, config_path, session, cwd, peers, env) as (peer, second_worker):
        assert second_worker != first_worker
        result = peer.run("spawn_process", dict(spawn, arguments=["-c", "print('resumed')"]))
        assert "[[exit_code]]: 0" in result and "resumed" in result.splitlines(), result
        messages = requests[0]["messages"]
        assert messages[-1]["role"] == "user" and "resumed" in json.dumps(messages[-1]["content"]), messages
        positions = [i for i, m in enumerate(messages[:-1]) if m.get("tool_calls") or m["role"] == "tool"]
        assert len(positions) == 2, messages
        call_index, result_index = positions
        assert result_index == call_index + 1, messages
        assert messages[call_index:result_index + 1] == original_exchange, messages

    removed = manage("remove")
    assert removed["status"] == "removed" and not allocation.exists(), removed
    assert manage("remove") == removed

    if sys.platform == "win32":
        # A local CA configuration error must terminate a WSS worker before
        # the reconnect loop. The plain worker above used the very same setting.
        tls_config = dict(config, client={"endpoint": "wss://127.0.0.1:1/events"},
                          persistence={"enabled": True, "backend": "sqlite", "directory": str(cwd / "wss-state")})
        tls_path = cwd / "wss.json"
        tls_path.write_text(json.dumps(tls_config), encoding="utf-8")
        failed = subprocess.run([launcher, "run", "--session", "invalid-wss-ca", "--config", tls_path],
                                cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                encoding="utf-8", errors="replace", timeout=10)
        assert failed.returncode == 1 and "Cannot load TLS trust from SSL_CERT_FILE" in failed.stdout, failed
