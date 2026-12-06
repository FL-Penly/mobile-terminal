"""Compare both release servers using the agents.py --codex-resume loopback fixture."""

import hashlib
import http.client
import json
import os
from pathlib import Path
import shlex
import statistics
import subprocess
import time


def hc(*args):
    return json.loads(subprocess.check_output(["hc", *args]))


def foreground_title(pane, session_id):
    for _ in range(50):
        record = hc("get", pane)
        argv = (record.get("foreground") or {}).get("argv", [])
        if ((record.get("status") or {}).get("app") == "codex"
                and argv[-2:] == ["resume", session_id] and record.get("title")):
            return record["title"]
        time.sleep(0.2)
    raise RuntimeError("Herdr did not observe the resumed Codex foreground")


def request(client, pane):
    start = time.perf_counter()
    client.request("GET", f"/api/herdr/transcript?pane={pane}")
    response = client.getresponse()
    body = response.read()
    return response.status, body, round((time.perf_counter() - start) * 1000, 3)


def measure(pane, session_id, title, rollout, index, clients):
    results = []
    expected_body = None
    for size in (1, 10_000, 100_000):
        with index.open("w") as file:
            for i in range(size):
                match = i == size // 2
                record = {"id": session_id if match else f"00000000-0000-4000-8000-{i:012x}",
                          "thread_name": title if match else "Other fixture"}
                print(json.dumps(record), file=file)
        samples = {port: [] for port in clients}
        for trial in range(9):
            for port in (tuple(clients) if trial % 2 == 0 else tuple(reversed(clients))):
                status, body, elapsed = request(clients[port], pane)
                assert status == 200, (port, status, body)
                if expected_body is None:
                    page = json.loads(body)
                    assert page["session"] == str(rollout) and page["agent"] == "codex"
                    assert b"PRIVATE AGENT FIXTURE DONE" in body
                    expected_body = body
                assert body == expected_body, f"Transcript changed on port {port}"
                if trial:  # Warm each server once per index size.
                    samples[port].append(elapsed)
        results.append({"indexRows": size, "samplesMs": samples,
                        "medianMs": {p: statistics.median(v) for p, v in samples.items()}})

    with index.open("a") as file:
        print(json.dumps({"id": session_id, "thread_name": title + " renamed elsewhere"}), file=file)
    errors = [request(client, pane)[:2] for client in clients.values()]
    assert errors[0] == errors[1] and errors[0][0] == 404
    error = json.loads(errors[0][1])
    assert error["error"] == "transcript_not_found"
    return {"results": results, "responseSha256": hashlib.sha256(expected_body).hexdigest(),
            "renamed": {"status": 404, "body": error}}


def main():
    root = Path(os.environ["VPN_RESULTS"])
    home = Path.home()
    assert os.environ["HC_SOCKET"] == "/tmp/vpn-core.sock"
    assert home.resolve() == (root / "home").resolve()
    assert Path.cwd() == Path(os.environ["VPN_FIXTURE"]).resolve()
    codex = [os.environ["VPN_CODEX_BIN"], "-c", "check_for_update_on_startup=false"]
    output = subprocess.check_output(
        [*codex, "exec", "--skip-git-repo-check", "--json", "print the fixture marker"],
        stdin=subprocess.DEVNULL, text=True, timeout=45,
    )
    events = [json.loads(line) for line in output.splitlines() if line.startswith("{")]
    session_id = next(e["thread_id"] for e in events if e.get("type") == "thread.started")
    sessions = home / ".codex/sessions"
    rollout, = sessions.glob(f"*/*/*/rollout-*-{session_id}.jsonl")
    pane = hc("run", "--bg", "exec " + shlex.join([*codex, "resume", session_id]))["address"]
    clients = {p: http.client.HTTPConnection("127.0.0.1", p, timeout=15) for p in (7701, 7702)}
    try:
        title = foreground_title(pane, session_id)
        report = measure(pane, session_id, title, rollout, home / ".codex/session_index.jsonl", clients)
        (root / "codex-resume.json").write_text(json.dumps(report, indent=2) + "\n")
    finally:
        for client in clients.values():
            client.close()
        hc("kill", pane)


if __name__ == "__main__":
    main()
