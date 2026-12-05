"""Seeded, printable bulk stream, gated by a key from the tested socket."""

import base64
import hashlib
import os
import sys
import tty
import termios
import time

payload = base64.b64encode(
    b"".join(hashlib.sha256(str(i).encode()).digest() for i in range(24576))
)
tty.setraw(0)
os.write(1, b"BULK READY")
while os.read(0, 1) != b"x":
    pass
os.write(1, b"BULKBEGIN\n")
for i in range(0, len(payload), 16384):
    os.write(1, payload[i : i + 16384])
os.write(1, b"BULKEND\n")
time.sleep(4)
