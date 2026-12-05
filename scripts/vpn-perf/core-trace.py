#!/usr/bin/env python3
"""Diagnostic-only hc transport tap, restricted to an isolated socket."""

import json
import os
import re
import subprocess
import sys
import threading
import time

assert os.environ["HC_SOCKET"] == "/tmp/vpn-core.sock" and sys.argv[1:] == ["connect"]
child = subprocess.Popen(
    ["hc", "connect"], stdin=subprocess.PIPE, stdout=subprocess.PIPE
)


def upload():
    try:
        while data := os.read(0, 65536):
            child.stdin.write(data)
            child.stdin.flush()
    finally:
        child.stdin.close()


threading.Thread(target=upload, daemon=True).start()
raw = (
    open(
        os.path.join(os.environ["VPN_RESULTS"], f"core-{os.getpid()}.stream"),
        "wb",
        buffering=0,
    )
    if os.environ.get("VPN_CAPTURE_RAW")
    else None
)
try:
    with open(
        os.path.join(os.environ["VPN_RESULTS"], f"core-{os.getpid()}.jsonl"),
        "w",
        buffering=1,
    ) as log:
        while data := os.read(child.stdout.fileno(), 65536):
            if raw:
                raw.write(data)
            rows = re.findall(rb"R(\d{5}) ", data)
            print(
                json.dumps(
                    [
                        time.time_ns() // 1000000,
                        len(data),
                        int(rows[-1]) if rows else None,
                        b"HALTED" in data,
                    ]
                ),
                file=log,
            )
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
except BrokenPipeError:
    pass
finally:
    child.terminate()
    child.wait()
