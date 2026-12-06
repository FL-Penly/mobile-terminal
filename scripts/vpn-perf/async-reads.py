"""Compare cached GETs during a blocked cold read, and real multi-file Git reviews."""
import concurrent.futures
import errno
import json
import os
import shutil
import subprocess
import time
from pathlib import Path
from urllib.request import Request, urlopen


def fetch(port, route, body=None):
    start = time.monotonic()
    req = Request(f"http://127.0.0.1:{port}{route}", data=body, headers={
        "Content-Type": "application/json", "Accept-Encoding": "gzip" if body is None else "identity",
    })
    with urlopen(req, timeout=10) as response:
        data = response.read()
    return (time.monotonic() - start) * 1000, data


def fixture():
    repo = Path(os.environ["VPN_FIXTURE"])
    assert repo.resolve() == Path.cwd().resolve() and (repo / ".git").is_dir()
    Path(os.environ["RUST_TERMINAL_CWD_FILE"]).write_text(str(repo))
    files = [f"file{i:03}.txt" for i in range(96)]
    for file in files:
        (repo / file).write_text("original\n")
    subprocess.run(["git", "add", "--", *files], check=True)
    for file in files:
        (repo / file).write_text(f"after {file}\n")
    return files


def wait_for_reader(fifo):
    deadline = time.monotonic() + 5
    while True:
        try:
            return os.open(fifo, os.O_WRONLY | os.O_NONBLOCK)
        except OSError as exc:
            if exc.errno != errno.ENXIO or time.monotonic() > deadline:
                raise
            time.sleep(.002)


def blocked_static(lab, output, variant, pool):
    # Separate listener and static directory; every sample uses a fresh FIFO.
    root = output / variant
    dist = Path(os.environ["VPN_DIST"]) if variant == "candidate" else lab / variant / "frontend/dist"
    shutil.copytree(dist, root)
    port = 7703 if variant == "base" else 7704
    checksum = root / "index.html.gz.sha256"
    verified_hash = checksum.read_bytes()
    checksum.unlink()
    os.mkfifo(checksum)
    proc = subprocess.Popen([lab / variant / "server/target/release/rust-terminal", "--port", str(port),
                             "--static-dir", root], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    samples = []
    try:
        writer = wait_for_reader(checksum)
        try:
            # Both servers have entered prewarming. Check if the router can
            # return health while the checksum bytes are still unavailable.
            deadline = time.monotonic() + .3
            listening = False
            while time.monotonic() < deadline:
                try:
                    _, data = fetch(port, "/api/health")
                    listening = json.loads(data)["status"] == "ok"
                    break
                except OSError:
                    time.sleep(.005)
        finally:
            os.write(writer, verified_hash)
            os.close(writer)
            checksum.unlink()
            checksum.write_bytes(verified_hash)
        for _ in range(100):
            try:
                _, expected = fetch(port, "/")
                break
            except OSError:
                time.sleep(.03)
        else:
            raise RuntimeError("server did not start")
        for i in range(6):
            name = f"cold{i}.html"
            (root / name).write_bytes(b"uncached" * 1024)
            fifo = root / (name + ".gz.sha256")
            os.mkfifo(fifo)
            cold = pool.submit(fetch, port, "/" + name)
            writer = wait_for_reader(fifo)
            try:
                warm = pool.submit(fetch, port, "/")
                time.sleep(.300)
            finally:
                os.close(writer)
            elapsed, data = warm.result()
            assert data == expected and cold.result()[1]
            samples.append(round(elapsed, 3))
    finally:
        proc.terminate()
        proc.wait(timeout=5)
    return {"warm_ms": samples, "healthy_during_preload": listening}


def main():
    lab = Path(os.environ["LAB"])
    output = Path(os.environ["VPN_RESULTS"])
    assert os.environ["HC_SOCKET"] == "/tmp/vpn-core.sock"
    assert subprocess.check_output(["ip", "-o", "link", "show"]).count(b"\n") == 1
    files = fixture()
    rows = []
    new_files = [f"new{i:03}.txt" for i in range(len(files))]
    for name in new_files:
        Path(name).write_text(f"untracked {name}\n")
    for kind, names in (("tracked", files), ("mixed", files[:48] + new_files[:48]), ("untracked", new_files)):
        body = json.dumps({"files": [{"file": name, "staged": False} for name in names]}).encode()
        expected = None
        for i in range(10):
            for port in ((7701, 7702) if i % 2 == 0 else (7702, 7701)):
                elapsed, data = fetch(port, "/api/git/batch-file-diff", body)
                diffs = json.loads(data)
                assert set(diffs) == set(names) and all(d["additions"] == 1 for d in diffs.values())
                if expected is None:
                    expected = diffs
                assert expected == diffs
                rows.append({"kind": kind, "port": port, "ms": round(elapsed, 3)})
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        cache = {v: blocked_static(lab, output, v, pool) for v in ("base", "candidate")}
    (output / "async.json").write_text(json.dumps({"review": rows, "static": cache}, indent=2))


if __name__ == "__main__":
    main()
