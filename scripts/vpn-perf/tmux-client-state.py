"""Exercise two real tmux clients, Git repositories and SSE streams inside lab.sh."""
import base64
import gzip
import http.client
import json
import os
from pathlib import Path
import pty
import subprocess
import time
from urllib.parse import urlencode

results = Path(os.environ["VPN_RESULTS"])
assert os.environ["RUST_TERMINAL_TMUX_SOCKET"] == "mtbench"
assert os.environ["HC_SOCKET"] == "/tmp/vpn-core.sock"
assert subprocess.check_output(["ip", "-o", "link", "show"]).count(b"\n") == 1
command = ["tmux", "-L", "mtbench", "-f", "/dev/null"]
clients = []


def tmux(*args):
    return subprocess.check_output([*command, *args], text=True).removesuffix("\n")


def read(path, tty, sse=False):
    params = {"client_tty": tty}
    if sse:
        params["list_encoding"] = "gzip"
    conn = http.client.HTTPConnection("127.0.0.1", 7702, timeout=10)
    try:
        conn.request("GET", path + "?" + urlencode(params))
        response = conn.getresponse()
        assert response.status == 200
        if not sse:
            return json.loads(response.read())
        for line in response:
            if line.startswith(b"data: "):
                return json.loads(line[6:])
        raise AssertionError("Stream ended before the initial event")
    finally:
        conn.close()


observations = []
try:
    names = [" current session ", "$0"]
    for index, name in enumerate(names):
        root = Path("/tmp") / f" 仓库:{index} "
        root.mkdir()
        subprocess.run(["git", "-C", root, "init", "-q", "-b", f"branch-{index}"], check=True)
        subprocess.run(["git", "-C", root, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
                        "commit", "-qm", "initial", "--allow-empty"], check=True)
        (root / f"marker-{index}.txt").touch()
        session = tmux("new-session", "-d", "-P", "-F", "#{session_id}", "-s", name, "exec sleep 120")
        script = "printf '\\033[?1049h'; exec sleep 120" if index == 0 else "exec sleep 120"
        tmux("split-window", "-t", session + ":", "-c", str(root), script)
        pid, fd = pty.fork()
        if pid == 0:
            os.execvpe("tmux", [*command, "attach", "-t", session], {**os.environ, "TERM": "xterm-256color"})
        clients.append((pid, fd))

    for index in range(8):
        tmux("new-session", "-d", "-s", f"background-{index}", "exec sleep 120")
    for _ in range(120):
        by_name = {name: tty for tty, name in (s.split(" ", 1) for s in
                   tmux("list-clients", "-F", "#{client_tty} #{client_session}").splitlines())}
        if all(name in by_name for name in names):
            break
        time.sleep(.1)
    else:
        raise AssertionError("Timed out waiting for both attached clients")
    # A tmux session may literally be named like a client device.
    tmux("new-session", "-d", "-s", by_name[names[0]], "exec sleep 120")
    for _ in range(120):
        if len(read("/api/tmux/list", by_name[names[0]])["sessions"]) == 11:
            break
        time.sleep(.1)
    else:
        raise AssertionError("Timed out waiting for discovery")
    for index, name in enumerate(names):
        tty = by_name[name]
        status = read("/api/git/status", tty)
        mode = read("/api/tmux/pane-mode", tty)
        event = read("/api/events", tty, sse=True)
        rows = json.loads(gzip.decompress(base64.b64decode(event["tmux"]["rows"], validate=True)))
        assert {s["name"] for s in rows["sessions"]} >= set(names)
        assert event["tmux"]["currentSession"] == name
        assert event["path"] == f"/tmp/ 仓库:{index} "
        assert mode["tuiActive"] == event["tuiActive"] == (index == 0)
        assert [row["file"] for row in status["unstaged"]] == [f"marker-{index}.txt"]
        assert event["branch"] == status["branch"] == f"branch-{index}"
        observations.append({"name": name, "path": event["path"], "mode": mode, "branch": event["branch"],
                             "files": status["unstaged"], "sessions": len(rows["sessions"])})
    (results / "tmux-client-state.json").write_text(json.dumps(observations, ensure_ascii=False, indent=2))
finally:
    subprocess.run([*command, "kill-server"], stderr=subprocess.DEVNULL)
    for pid, fd in clients:
        os.close(fd)
        os.waitpid(pid, 0)
