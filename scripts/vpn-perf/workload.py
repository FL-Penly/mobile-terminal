"""Deterministic terminal workload. Run only as a new isolated core terminal."""

import argparse
import base64
import hashlib
import os
import select
import signal
import sys
import termios
import time
import tty

p = argparse.ArgumentParser()
p.add_argument("log")
p.add_argument("--history", type=int, default=2200)
p.add_argument("--burst", type=int, default=1)
p.add_argument("--limit", type=int, default=0)
p.add_argument("--label", default="")
p.add_argument("--alt", action="store_true")
args = p.parse_args()
log = open(args.log, "w", buffering=1)


def record(kind):
    print(kind, time.time_ns() // 1000000, file=log)


def line(i):
    value = base64.b64encode(hashlib.sha256(str(i).encode()).digest()).decode()
    return f"R{i:05} {value}"


busy = False


def stop(*_):
    global busy
    record("stop")
    busy = False
    print("\r\nHALTED", flush=True)


old = termios.tcgetattr(0)
signal.signal(signal.SIGINT, stop)
try:
    tty.setcbreak(0)
    for i in range(args.history):
        print(line(i))
    if args.alt:
        sys.stdout.write("\x1b[?1049h\x1b[2J\x1b[H")
    print(("LAB READY " + args.label).rstrip(), flush=True)
    i = 0
    while True:
        if select.select([0], [], [], 0.01 if busy else 1)[0]:
            data = os.read(0, 8192)
            if not data:
                break
            for byte in data:
                ch = chr(byte)
                if ch in "abcdefghijklmnopqrstuvwxyz":
                    record(ch)
                    print(f"\r\nACK-{ch}!", flush=True)
                if ch == "B":
                    record("busy-start")
                    busy = True
        if busy:
            batch = min(args.burst, args.limit - i) if args.limit else args.burst
            for _ in range(batch):
                print(line(10000 + i))
                i += 1
                if i % 100 == 0:
                    record(f"row-{i}")
            sys.stdout.flush()
finally:
    termios.tcsetattr(0, termios.TCSANOW, old)
