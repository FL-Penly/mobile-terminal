import os
import sys
import tty

tty.setraw(0)
os.write(1, b"\x1b[?2004hINPUT READY\r\n$ ")
with open(sys.argv[1], "wb", buffering=0) as log:
    while chunk := os.read(0, 8192):
        log.write(chunk)
