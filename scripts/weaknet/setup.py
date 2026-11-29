#!/usr/bin/env python3
import json
import os
import pathlib
import socket
import shlex
import tempfile
import urllib.parse
import subprocess
import time
import urllib.request

state = pathlib.Path(os.environ.get('MT_WEAKNET_STATE', pathlib.Path.home() / '.local/share/mt-weaknet'))
root = pathlib.Path(os.environ.get('MT_WEAKNET_ROOT', pathlib.Path.home() / 'project/mobile-terminal-weaknet')).resolve()
baseline = pathlib.Path(os.environ.get('MT_BASELINE_ROOT', root.parent / 'mobile-terminal-baseline')).resolve()
state.mkdir(parents=True, exist_ok=True)
(state / 'logs').mkdir(exist_ok=True)
manifest_path = state / 'bench-state.json'
if manifest_path.exists():
    previous = json.loads(manifest_path.read_text())
    live = [p for p in previous.get('processes', []) if pathlib.Path(f'/proc/{p["pid"]}').exists()]
    if live:
        raise SystemExit(f'Test bench already running: {live}')
for port in [7701, 7702, 7703, 7704, 7711, 7712, 7713, 7714, 8474]:
    with socket.socket() as sock:
        try:
            sock.bind(('127.0.0.1', port))
        except OSError:
            raise SystemExit(f'Port {port} occupied; refusing to replace an unknown process')
manifest = {'root': str(root), 'baseline': str(baseline), 'processes': [], 'panes': {}}

def save():
    manifest_path.write_text(json.dumps(manifest, indent=2))


def start(command, name, env=None):
    with open(state / 'logs' / f'{name}.log', 'ab') as log:
        proc = subprocess.Popen(command, env=env, stdout=log, stderr=log, start_new_session=True)
    manifest['processes'].append({'pid': proc.pid, 'command': command, 'name': name,
                                  'start_ticks': pathlib.Path(f'/proc/{proc.pid}/stat').read_text().split()[21]})
    save()
    return proc

scratch = pathlib.Path(tempfile.mkdtemp(prefix='hc-', dir=state))
core_env = {'HC_SESSION': 'mtbench', 'HC_SOCKET': str(scratch / 'core.sock'),
            'XDG_STATE_HOME': str(scratch / 'state'), 'XDG_CONFIG_HOME': str(scratch / 'config'),
            'XDG_DATA_HOME': str(scratch / 'data'), 'RUST_TERMINAL_TMUX_SOCKET': 'mtbench'}
manifest['core_env'] = core_env
save()
env = {**os.environ, **core_env}
subprocess.run(['hc', 'server', 'start'], env=env, check=True)
for port, server, page in [(7701, baseline, baseline), (7702, root, root), (7703, root, baseline), (7704, baseline, root)]:
    start([str(server / 'server/target/release/rust-terminal'), '--port', str(port), '--shell', 'zsh', '--static-dir', str(page / 'frontend/dist')], f'bench-{port}', env)
start([str(state / 'bin/toxiproxy-server-linux-amd64'), '-host', '127.0.0.1'], 'toxiproxy')
for port in [7701, 7702, 7703, 7704, 8474]:
    for attempt in range(50):
        try:
            urllib.request.urlopen(f'http://127.0.0.1:{port}/' + ('version' if port == 8474 else 'api/health'), timeout=3)
            break
        except OSError:
            time.sleep(.1)
    else:
        raise SystemExit(f'{port} did not become ready; inspect logs and teardown')
for port in range(7701, 7705):
    body = json.dumps({'name': f'mt{port}', 'listen': f'127.0.0.1:{port + 10}', 'upstream': f'127.0.0.1:{port}'}).encode()
    request = urllib.request.Request('http://127.0.0.1:8474/proxies', data=body, headers={'Content-Type': 'application/json'})
    urllib.request.urlopen(request, timeout=3).read()
for port in range(7701, 7706):
    query = urllib.parse.urlencode({'name': f'mtbench-{port}', 'cwd': str(root)})
    reply = urllib.request.urlopen(f'http://127.0.0.1:7702/api/herdr/create?{query}', timeout=10)
    manifest['panes'][str(port)] = json.load(reply)['paneId']
save()
simulator = pathlib.Path(__file__).resolve().parent / 'agent-sim.py'
for port in range(7701, 7705):
    pane = manifest['panes'][str(port)]
    subprocess.run(['hc','send',pane,f'python3 {shlex.quote(str(simulator))} --rate 0'],env=env,check=True,stdout=subprocess.DEVNULL)
print(json.dumps(manifest, indent=2))
