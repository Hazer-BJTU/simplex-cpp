"""Exercise UTF-8 JSON paths through a real worker and inspect the image sent to its model."""
import base64
import json
from pathlib import Path
import sys
import tempfile

from worker_lifecycle_fixture import running_worker, worker_services, worker_test_environment


launcher = Path(sys.argv[1]).resolve(strict=True)
requests = []
with tempfile.TemporaryDirectory() as temp, worker_services(requests.append) as (peers, config):
    cwd = Path(temp) / "工作区🐈"
    cwd.mkdir()
    document = cwd / "说明.txt"
    document.write_bytes(b"original text")
    image = cwd / "照片.图🐈"
    image.write_bytes((Path(__file__).resolve().parents[2] / "utils/fileio/test/fixtures/pixel.png").read_bytes())
    config["tools"] = {"intrinsic": ["reading", "editing", "modality_assist"]}
    config["modality_assist_model"] = "fixture"
    config["persistence"] = {"backend": "sqlite", "directory": str(cwd / "state")}
    source = cwd / "worker.json"
    source.write_text(json.dumps(config, ensure_ascii=False), encoding="utf-8")
    with running_worker(launcher, source, "unicode-files", cwd, peers, worker_test_environment()) as (peer, _):
        for mode in ("lines", "bytes"):
            result = peer.run("read_text", {"path": str(document), "mode": mode})
            assert "original text" in result and document.name in result, result
        result = peer.run("str_replace_edit", {"path": str(document), "old_text": "original", "new_text": "已改"})
        assert document.read_text(encoding="utf-8") == "已改 text", result
        result = peer.run("modality_assist", {"path": [str(image)], "request": "Identify the image"})
        assert "fixture image received" in result and image.name in result, result
        images = [part["image_url"]["url"] for request in requests for message in request["messages"]
                  if isinstance(message.get("content"), list) for part in message["content"] if part["type"] == "image_url"]
        assert images == ["data:image/png;base64," + base64.b64encode(image.read_bytes()).decode("ascii")]
