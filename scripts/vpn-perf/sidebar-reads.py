"""Exercise sidebar validators against a live, isolated tmux server and Herdr core."""
import gzip
import http.client
import json
import os
from pathlib import Path
import subprocess
import time

result = Path(os.environ["VPN_RESULTS"])
assert os.environ["HC_SOCKET"] == "/tmp/vpn-core.sock"
assert os.environ["RUST_TERMINAL_TMUX_SOCKET"] == "mtbench"
assert subprocess.check_output(["ip", "-o", "link", "show"]).count(b"\n") == 1


def get(port, route, tag=None):
    headers = {"Accept-Encoding": "gzip"}
    if tag:
        headers["If-None-Match"] = tag
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        conn.request("GET", route, headers=headers)
        response = conn.getresponse()
        body = response.read()
        if response.status == 304:
            assert not body
            data = None
        else:
            assert response.status == 200
            data = json.loads(gzip.decompress(body) if response.getheader("Content-Encoding") == "gzip" else body)
        return response.status, data, len(body), response.getheader("ETag")
    finally:
        conn.close()


def tmux(*args):
    subprocess.run(["tmux", "-L", "mtbench", *args], check=True)


def hc(*args):
    return json.loads(subprocess.check_output(["hc", *args]))


def rpc(method, params):
    request = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    reply = subprocess.check_output(["hc", "connect"], input=json.dumps(request) + "\n", text=True)
    return json.loads(reply)["result"]


def install_layout(addresses):
    tabs = []
    for i, address in enumerate(addresses):
        block = {"type": "block", "content": {"terminal": address}}
        tabs.append({"id": f"tab-{i}", "name": f"feature-{i}", "root": {"type": "row", "children": [block]}})
    doc = rpc("doc.get", {"name": "herdr-app"})
    space = {"id": "sidebar", "name": "Sidebar", "folder": str(result / "repo"), "tabs": tabs}
    rpc("doc.set", {"name": "herdr-app", "version": doc["version"], "value": {"spaces": [space]}})


def check(mux, changed, ready):
    route = f"/api/{mux}/list?view=sidebar"
    rows = []
    def read(port, tag=None):
        status, data, size, next_tag = get(port, route, tag)
        rows.append({"port": port, "status": status, "bytes": size, "conditional": bool(tag)})
        return status, data, next_tag

    def wait_for_change(port, tag, want_change):
        for _ in range(100):
            status, data, observed = read(port, tag)
            if status == 200 and ready(data, want_change):
                return data, observed
            time.sleep(.1)
        raise AssertionError(f"{mux} did not expose expected rows")

    def matching_views(changed):
        for _ in range(40):
            old, _ = wait_for_change(7701, None, changed)
            new, tag = wait_for_change(7702, None, changed)
            if tag and all(old[key] == new[key] for key in new) and read(7702, tag)[0] == 304:
                return tag
            time.sleep(.1)
        raise AssertionError(f"{mux} views did not settle")

    tag = matching_views(False)
    for _ in range(3):
        assert read(7702, tag)[0] == 304
        assert read(7701)[0] == 200
    changed()
    _, fresh = wait_for_change(7702, tag, True)
    assert fresh and fresh != tag
    fresh = matching_views(True)
    assert read(7702, fresh)[0] == 304
    return rows


for i in range(21):
    tmux("new-session", "-d", "-s", f"sidebar-{i}", "sleep 120")
panes = [hc("run", "--no-parent", "--label", "herdr.seen=0", "--bg", "sleep", "120")["address"] for _ in range(48)]
install_layout(panes)


def tmux_ready(data, changed):
    names = {row["name"] for row in data["otherSessions"]}
    for group in data["projectGroups"]:
        names.update(row["name"] for row in group["sessions"])
    return len(names) == 21 and ("sidebar-renamed" in names) == changed


def herdr_ready(data, changed):
    rows = {pane["pane_id"]: pane for pane in data["panes"]}
    return set(rows) == set(panes) and rows[panes[0]].get("seen") == ("1" if changed else "0")


samples = {
    "tmux": check("tmux", lambda: tmux("rename-session", "-t", "=sidebar-0", "sidebar-renamed"), tmux_ready),
    "herdr": check("herdr", lambda: hc("label", panes[0], "herdr.seen=1"), herdr_ready),
}
(result / "sidebar-reads.json").write_text(json.dumps(samples, indent=2))
