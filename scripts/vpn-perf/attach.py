"""Measure isolated core attach frames at a fixed size."""

import hashlib
import json
import os
import select
import struct
import subprocess
import sys
import time
import zlib

assert os.environ["HC_SOCKET"].startswith("/tmp/vpn-")


def capture(pane, lines):
    start = time.monotonic()
    with subprocess.Popen(
        ["hc", "connect"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0
    ) as proc:

        def send(ch, typ, data):
            proc.stdin.write(struct.pack("<IBI", ch, typ, len(data)) + data)

        def read(n):
            out = bytearray()
            while len(out) < n:
                part = proc.stdout.read(n - len(out))
                if not part:
                    raise EOFError()
                out.extend(part)
            return bytes(out)

        def frame():
            channel, typ, length = struct.unpack("<IBI", read(9))
            return channel, typ, read(length)

        proc.stdin.write(
            b'{"jsonrpc":"2.0","id":1,"method":"hello","params":{"framed":true}}\n'
        )
        assert "result" in json.loads(proc.stdout.readline())
        rpc = {
            "jsonrpc": "2.0",
            "method": "terminal.attach",
            "id": 1,
            "params": {"terminal": pane, "cols": 54, "rows": 43, "history": lines},
        }
        send(0, 0, json.dumps(rpc).encode())
        channel = json.loads(frame()[2])["result"]["channel"]
        send(channel, 1, struct.pack("<I", 1024 * 1024))
        frames = []
        compressor = zlib.compressobj(wbits=-15)
        while select.select([proc.stdout], [], [], 0.2)[0]:
            ch, typ, data = frame()
            if ch == channel and typ == 0:
                frames.append(
                    {
                        "bytes": len(data),
                        "deflate": len(
                            compressor.compress(data)
                            + compressor.flush(zlib.Z_SYNC_FLUSH)
                        ),
                        "sha256": hashlib.sha256(data).hexdigest(),
                        "ready": b"LAB READY" in data,
                        "ms": round(1000 * (time.monotonic() - start), 1),
                    }
                )
                send(ch, 1, struct.pack("<I", len(data)))
        proc.terminate()
        return frames


if __name__ == "__main__":
    print(
        json.dumps(
            [
                {"history": lines, "frames": capture(sys.argv[1], lines)}
                for lines in (2000, 100, 0, 2000)
            ]
        )
    )
