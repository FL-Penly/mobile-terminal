#!/usr/bin/env python3
"""Test peer for hc connect: line RPC or a framed terminal stream."""
import json
import os
import socket
import struct
import sys

reader, writer = sys.stdin.buffer, sys.stdout.buffer
request = json.loads(reader.readline())
if path := os.environ.get("TEST_CORE_RPC_SOCKET"):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.connect(path)
        if request["method"] == "events.subscribe":
            sock.sendall(json.dumps(request).encode() + b"\n")
            while data := sock.recv(16384):
                writer.write(data)
                writer.flush()
            # Signal subscription EOF but retain the socket until our owner
            # releases us. The peer can use this half-close as a read barrier.
            os.close(1)
            reader.read()
            sys.exit(0)
        with sock.makefile("rb") as replies:
            while True:
                sock.sendall(json.dumps(request).encode() + b"\n")
                writer.write(replies.readline())
                writer.flush()
                line = reader.readline()
                if not line:
                    break
                request = json.loads(line)
    sys.exit(0)

def reply(channel, kind, data):
    writer.write(struct.pack("<IBI", channel, kind, len(data)) + data)
    writer.flush()

def receive():
    header = reader.read(9)
    if not header:
        return None
    channel, kind, size = struct.unpack("<IBI", header)
    return channel, kind, reader.read(size)

assert request["method"] == "hello"
writer.write(b'{"id":1,"result":{"framed":true}}\n')
writer.flush()
_, _, body = receive()
request = json.loads(body)
assert request["method"] == "terminal.attach" and request["params"]["terminal"] == "t1"
if kind := os.environ.get("TEST_ATTACH_ERROR"):
    reply(0, 0, json.dumps({"id": 1, "error": {"code": -32000, "data": {
        "kind": kind, "hint": "read what it left: hc read t1"
    }, "message": "terminal is unavailable"}}).encode())
    sys.exit(0)
reply(0, 0, b'{"id":1,"result":{"channel":1}}')
assert receive()[1] == 1
reply(1, 0, b"FULL-1")
while (msg := receive()) is not None:
    _, kind, data = msg
    if kind == 2:
        break
    if kind == 0:
        reply(1, 0, b"ECHO:" + data)
