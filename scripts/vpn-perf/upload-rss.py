"""Run inside lab.sh via: python3 /absolute/path/to/upload-rss.py upload|dump-file."""

import argparse
import concurrent.futures
import hashlib
import http.client
import json
import os
from pathlib import Path
import threading
import time

CLIENTS = 6
CHUNK = b'A' * (64 * 1024)
CHUNKS = 256


def resident_kib(pid):
    for line in Path(f'/proc/{pid}/status').read_text().splitlines():
        if line.startswith('VmRSS:'):
            return int(line.split()[1])
    raise ValueError(f'VmRSS unavailable for {pid}')


def upload(port, route, index, sent, release):
    digest = hashlib.sha256()
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=30)
    try:
        connection.putrequest('POST', f'/api/{route}')
        connection.putheader('Content-Length', str(len(CHUNK) * CHUNKS + 1))
        connection.putheader('X-Filename', f'test-{index}.bin')
        connection.endheaders()
        for _ in range(CHUNKS):
            connection.send(CHUNK)
            digest.update(CHUNK)
        sent.wait(timeout=30)
        if not release.wait(timeout=30):
            raise TimeoutError('RSS sampler did not release the uploads')
        last = bytes([index])
        connection.send(last)
        digest.update(last)
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError(f'HTTP {response.status}: {response.read()!r}')
        path = Path(json.load(response)['path'])
        actual = hashlib.sha256()
        with path.open('rb') as source:
            while block := source.read(len(CHUNK)):
                actual.update(block)
        if actual.digest() != digest.digest():
            raise ValueError(f'Content mismatch at {path}')
        path.unlink()
    finally:
        connection.close()


def sample(results, service, port, route):
    pid = int((results / f'{service}.pid').read_text())
    start = resident_kib(pid)
    sent = threading.Barrier(CLIENTS + 1)
    release = threading.Event()
    with concurrent.futures.ThreadPoolExecutor(CLIENTS) as pool:
        jobs = [pool.submit(upload, port, route, i, sent, release) for i in range(CLIENTS)]
        try:
            sent.wait(timeout=30)
            time.sleep(0.25)
            active = resident_kib(pid)
        finally:
            release.set()
        for job in jobs:
            job.result()
    return {'port': port, 'startKiB': start, 'activeKiB': active, 'deltaKiB': active - start}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Compare RSS while six 16 MiB requests await their final byte.')
    parser.add_argument('route', choices=['upload', 'dump-file'])
    args = parser.parse_args()
    if Path.cwd() != Path(os.environ['VPN_FIXTURE']).resolve() or os.environ['HC_SOCKET'] != '/tmp/vpn-core.sock':
        raise SystemExit('Run this benchmark in the vpn-perf lab.')
    results = Path(os.environ['VPN_RESULTS'])
    rows = [sample(results, server, port, args.route) for server, port in [('base', 7701), ('candidate', 7702)]]
    output = json.dumps(rows)
    print(output)
    (results / 'rss.json').write_text(output + '\n')
