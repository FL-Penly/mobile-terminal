"""Measure Git panel reads against both release servers inside lab.sh."""
import gzip
import hashlib
import http.client
import json
import os
from pathlib import Path
import subprocess
import time
from urllib.parse import urlencode


def git(*args, data=None):
    return subprocess.check_output(["git", *args], input=data, text=True).strip()


def request(client, route):
    start = time.monotonic()
    client.request("GET", route, headers={"Accept-Encoding": "gzip"})
    res = client.getresponse()
    wire = res.read()
    elapsed = (time.monotonic() - start) * 1000
    body = gzip.decompress(wire) if res.getheader("Content-Encoding") == "gzip" else wire
    return res.status, json.loads(body), round(elapsed, 3)


def measure(clients, route, label):
    expected = None
    samples = {port: [] for port in clients}
    for i in range(13):
        for port in (tuple(clients) if i % 2 == 0 else tuple(reversed(clients))):
            status, body, elapsed = request(clients[port], route)
            assert status == 200, (route, status, body)
            if expected is None:
                expected = body
            assert body == expected, (label, port)
            if i:
                samples[port].append(elapsed)
    digest = hashlib.sha256(json.dumps(expected, sort_keys=True).encode()).hexdigest()
    return expected, {"query": label, "samplesMs": samples, "jsonSha256": digest}


def main():
    fixture = Path(os.environ["VPN_FIXTURE"]).resolve()
    result = Path(os.environ["VPN_RESULTS"])
    assert Path.cwd() == fixture and Path.home().resolve() == (result / "home").resolve()
    assert os.environ["HC_SOCKET"] == "/tmp/vpn-core.sock"
    git("checkout", "-qb", "panel-bench")
    git("config", "user.name", "Fixture")
    git("config", "user.email", "fixture@example.invalid")
    clients = {p: http.client.HTTPConnection("127.0.0.1", p, timeout=15) for p in (7701, 7702)}
    _, created, _ = request(clients[7702], "/api/herdr/create?" + urlencode({"cwd": fixture, "name": "panel"}))
    target = urlencode({"mux": "herdr", "pane": created["paneId"]})
    for _ in range(100):
        if all(request(c, "/api/diff?metadata_only=true&" + target)[0] == 200 for c in clients.values()):
            break
        time.sleep(.1)
    rows = []
    start = 0
    for count, refs in ((80, 8), (4000, 1000)):
        for i in range(start, count):
            path = fixture / f"file-{i:05}.txt"
            path.write_text("original\n")
        git("add", ".")
        git("commit", "-qm", f"generate {count} files")
        oid = git("rev-parse", "HEAD")
        git("update-ref", "--stdin", data="".join(
            f"update refs/{namespace}/b{i:04} {oid}\n"
            for namespace in ("heads", "remotes/origin") for i in range(refs // 2)
        ))
        for i in range(0, count, 19):
            (fixture / f"file-{i:05}.txt").write_text(f"changed {count}\n")
        for name, route in (("metadata", "/api/diff?metadata_only=true&"), ("branches", "/api/git/branches?"),
                            ("status", "/api/git/status?")):
            body, sample = measure(clients, route + target, name)
            if name == "status":
                assert len(body["unstaged"]) == len(range(0, count, 19)) and not body["staged"]
            if name == "branches":
                assert len(body["local"]) == refs // 2 + 1 and len(body["remote"]) == refs // 2
            assert body.get("branch", body.get("current")) == "panel-bench"
            rows.append({"tracked": count, "extraBranches": refs, **sample})
        start = count
    for client in clients.values():
        client.close()
    (result / "git-metadata.json").write_text(json.dumps(rows, indent=2) + "\n")


if __name__ == "__main__":
    main()
