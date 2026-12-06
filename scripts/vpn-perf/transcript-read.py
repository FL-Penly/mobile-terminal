"""Compare complete HTTP responses in the disposable agents.py --transcript fixture."""

import http.client
import json
import os
from pathlib import Path
import sys
import time
from urllib.parse import urlencode


def receive(client, pane, **params):
    start = time.perf_counter()
    client.request("GET", "/api/herdr/transcript?" + urlencode({"pane": pane, **params}))
    response = client.getresponse()
    data = response.read()
    elapsed_ms = (time.perf_counter() - start) * 1000
    assert response.status == 200, response.status
    return elapsed_ms, len(data), json.loads(data)


def append_sample(path, mode, size):
    with path.open("a") as output:
        def record(kind, content):
            item = {"type": kind, "message": {"role": kind, "content": content}}
            output.write(json.dumps(item, ensure_ascii=False, separators=(",", ":")) + "\n")

        # Separate samples by more than a full page, keeping earlier cursors valid.
        for i in range(65):
            record("user", f"older 中文🙂 {i}")
        if size:
            text = "ABab019+" * (size * 1024 * 1024 // 8)
            content = [{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": text}}] if mode == "image" else text
            record("assistant", [{"type": "tool_use", "id": "u", "name": "Bash", "input": {"command": "synthetic echo"}}])
            record("user", [{"type": "tool_result", "tool_use_id": "u", "content": content}])
        for i in range(8):
            record("user", f"latest 中文🙂 {i}")


def main(pane):
    root = Path(os.environ["VPN_RESULTS"])
    assert Path.home().resolve() == (root / "home").resolve()
    assert Path.cwd().resolve() == Path(os.environ["VPN_FIXTURE"]).resolve()
    assert os.environ["HC_SOCKET"] == "/tmp/vpn-core.sock"
    clients = {p: http.client.HTTPConnection("127.0.0.1", p, timeout=30) for p in (7701, 7702)}
    results = []
    try:
        for _ in range(20):
            try:
                _, _, initial = receive(clients[7701], pane)
                break
            except AssertionError:
                time.sleep(0.25)
        else:
            raise RuntimeError("The isolated Claude session is not ready")
        path = Path(initial["session"]).resolve(strict=True)
        assert path.is_relative_to(Path.home().resolve() / ".claude/projects")
        assert path.suffix == ".jsonl"
        for mode, size in [("normal", 0), ("image", 8), ("text", 8), ("image", 32), ("text", 32)]:
            append_sample(path, mode, size)
            _, wire_bytes, expected = receive(clients[7701], pane)
            assert len(expected["blocks"]) == 50 and expected["cursor"]
            assert expected["blocks"][-1]["text"] == "latest 中文🙂 7"
            assert receive(clients[7702], pane)[2] == expected
            previous = {"before": expected["cursor"], "session": expected["session"]}
            assert receive(clients[7701], pane, **previous)[2] == receive(clients[7702], pane, **previous)[2]
            timings = {p: [] for p in clients}
            for round_id in range(12):
                for port in ((7702, 7701) if round_id % 2 else (7701, 7702)):
                    elapsed, _, data = receive(clients[port], pane)
                    assert data == expected
                    timings[port].append(round(elapsed, 3))
            results.append({"mode": mode, "sizeMiB": size, "bytes": wire_bytes, "httpMs": timings})
            (root / "transcript-read.json").write_text(json.dumps(results, indent=2))
    finally:
        for client in clients.values():
            client.close()


if __name__ == "__main__":
    main(sys.argv[1])
