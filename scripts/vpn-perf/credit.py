"""Hold only core-to-reader credit. Check if the producer slows or loses rows."""

import json
import os
import pathlib
import re
import struct
import subprocess
import threading
import time
import zlib
import hashlib

assert os.environ["HC_SOCKET"] == "/tmp/vpn-core.sock"
root = pathlib.Path(os.environ["VPN_RESULTS"])


def hc(*args):
    return json.loads(subprocess.check_output(["hc", *args]))


def batch_cost(chunks):
    sums = []
    raw = b"".join(data for _, data in chunks)
    for interval in (0, 4, 10, 20, 40):
        groups = []
        for ts, chunk in chunks:
            if not groups or ts - groups[-1][0] >= interval:
                groups.append((ts, bytearray()))
            groups[-1][1].extend(chunk)
        encoder = zlib.compressobj(wbits=-15)
        frames = [
            encoder.compress(data) + encoder.flush(zlib.Z_SYNC_FLUSH)
            for _, data in groups
        ]
        reconstructed = zlib.decompressobj(-15).decompress(b"".join(frames))
        assert raw == reconstructed
        sums.append(
            {
                "intervalMs": interval,
                "frames": len(frames),
                "payloadWithPrefixes": sum(len(f) + 1 for f in frames),
            }
        )
    return {"sha256": hashlib.sha256(raw).hexdigest(), "trials": sums}


def trial(window):
    remote = root / f"credit-{window}.remote"
    script = pathlib.Path(__file__).with_name("workload.py")
    pane = hc("run", "--bg", f"python3 '{script}' '{remote}' --history 8 --burst 24")[
        "address"
    ]
    time.sleep(0.3)
    conn = subprocess.Popen(
        ["hc", "connect"], stdin=subprocess.PIPE, stdout=subprocess.PIPE
    )
    rpc = {"jsonrpc": "2.0", "id": 1, "method": "hello", "params": {"framed": True}}
    conn.stdin.write(json.dumps(rpc).encode() + b"\n")
    conn.stdin.flush()
    assert "result" in json.loads(conn.stdout.readline())
    lock = threading.Lock()

    def send(ch, typ, data):
        with lock:
            conn.stdin.write(struct.pack("<IBI", ch, typ, len(data)) + data)
            conn.stdin.flush()

    def read():
        ch, typ, n = struct.unpack("<IBI", conn.stdout.read(9))
        return ch, typ, conn.stdout.read(n)

    rpc.update(
        method="terminal.attach",
        params={"terminal": pane, "cols": 52, "rows": 46, "history": 0},
    )
    send(0, 0, json.dumps(rpc).encode())
    ch = json.loads(read()[2])["result"]["channel"]
    chunks = []
    full = threading.Event()

    def pump():
        try:
            while True:
                c, t, data = read()
                if c == ch and t == 0:
                    chunks.append((time.time_ns() // 1000000, data))
                    if full.is_set():
                        send(ch, 1, struct.pack("<I", len(data)))
        except (BrokenPipeError, struct.error, ValueError):
            pass

    thread = threading.Thread(target=pump, daemon=True)
    thread.start()
    send(ch, 1, struct.pack("<I", window))
    time.sleep(0.1)
    send(ch, 0, b"B")
    time.sleep(3)
    stop = time.time_ns() // 1000000
    send(ch, 0, b"\x03")
    time.sleep(0.1)
    held = sum(len(data) for _, data in chunks)
    full.set()
    send(ch, 1, struct.pack("<I", 1048576))
    time.sleep(1.5)
    conn.terminate()
    conn.wait()
    thread.join(1)
    hc("kill", pane)
    data = b"".join(v for _, v in chunks)
    rows = [int(n) for n in re.findall(rb"R(\d{5}) ", data) if int(n) >= 10000]
    journal = remote.read_text().splitlines()
    return {
        "credit": window,
        "batch": batch_cost(chunks),
        "bytesBeforeRelease": held,
        "bytes": len(data),
        "rows": len(rows),
        "first": rows[:1],
        "last": rows[-1:],
        "ordered": rows == list(range(10000, 10000 + len(rows))),
        "remoteStopMs": int(
            next(s.split()[1] for s in journal if s.startswith("stop "))
        )
        - stop,
        "rowCheckpoints": [s for s in journal if s.startswith("row-")][-1:],
        "stopReceived": b"HALTED" in data,
    }


(root / "credit.json").write_text(
    json.dumps([trial(w) for w in [1048576, 16384, 2048]], indent=2)
)
