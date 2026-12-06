"""Measure large finite API responses inside scripts/vpn-perf/lab.sh."""

import gzip
import hashlib
import http.client
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import time
from urllib.parse import urlencode
from urllib.request import Request, urlopen


def configure_proxy(port):
    name = f"json{port}"

    def post(route, data):
        request = Request(
            f"http://127.0.0.1:8474{route}",
            json.dumps(data).encode(),
            {"Content-Type": "application/json"},
        )
        with urlopen(request, timeout=5) as response:
            assert response.status < 300

    post("/proxies", {
        "name": name,
        "listen": f"127.0.0.1:{port + 10}",
        "upstream": f"127.0.0.1:{port}",
    })
    for direction in ("upstream", "downstream"):
        for kind, settings in (("latency", {"latency": 400, "jitter": 0}), ("bandwidth", {"rate": 32})):
            post(f"/proxies/{name}/toxics", {"type": kind, "stream": direction, "attributes": settings})


def measure(port, route):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        start = time.monotonic()
        conn.request("GET", route, headers={"Accept-Encoding": "gzip"})
        response = conn.getresponse()
        wire = response.read()
        elapsed = (time.monotonic() - start) * 1000
        assert response.status == 200, (route, response.status)
        encoding = response.headers.get("Content-Encoding", "identity")
        assert encoding in ("gzip", "identity")
        data = gzip.decompress(wire) if encoding == "gzip" else wire
        obj = json.loads(data)
        canonical = json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()
        return obj, {
            "ms": round(elapsed, 3), "encoding": encoding, "wire": len(wire),
            "raw": len(data), "json_sha256": hashlib.sha256(canonical).hexdigest(),
        }
    finally:
        conn.close()


def main():
    profile = sys.argv[1] if len(sys.argv) > 1 else "P2"
    assert profile in ("P2", "LAN")
    assert os.environ["HC_SOCKET"] == "/tmp/vpn-core.sock"
    assert os.environ["RUST_TERMINAL_CWD_FILE"] == "/tmp/vpn-cwd"
    assert subprocess.check_output(["ip", "-o", "link", "show"]).count(b"\n") == 1
    results = Path(os.environ["VPN_RESULTS"])
    fixture = Path(os.environ["VPN_FIXTURE"])
    assert Path.cwd().resolve() == fixture.resolve()
    if profile == "P2":
        for port in (7701, 7702):
            configure_proxy(port)
    with (fixture / "output.txt").open("x") as output:
        for i in range(1800):
            output.write(f"{i:05d} 已连接 workspace=perf status=ready details=terminal output verify\n")
    Path("/tmp/vpn-cwd").write_text(str(fixture))
    script = Path(__file__).resolve().with_name("workload.py")
    command = shlex.join(["python3", str(script), str(results / "workload.log"), "--history", "2200"])
    pane = json.loads(subprocess.check_output(["hc", "run", "--bg", command]))["address"]
    try:
        history = "/api/herdr/page-up?" + urlencode({"pane": pane, "before": 0})
        for _ in range(100):
            snapshot, _ = measure(7701, history)
            if "LAB READY" in snapshot["lines"]:
                break
            time.sleep(0.05)
        else:
            raise RuntimeError("Fixture did not finish writing its history")
        digests = {}
        rows = []
        for i in range(3 if profile == "P2" else 16):
            for port in ((7702, 7701) if i % 2 else (7701, 7702)):
                for name, route in (("diff", "/api/diff"), ("history", history)):
                    obj, sample = measure(port + (10 if profile == "P2" else 0), route)
                    if name == "diff":
                        assert len(obj["files"]) == 1
                    else:
                        assert len(obj["lines"]) == 1000
                    assert digests.setdefault(name, sample["json_sha256"]) == sample["json_sha256"]
                    rows.append({"round": i, "port": port, "name": name, **sample})
                    (results / "api.json").write_text(json.dumps(rows, indent=2))
    finally:
        subprocess.run(["hc", "kill", pane], check=True, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    main()
