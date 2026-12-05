"""Prepare only the panes expected by the repository's browser regression."""

import json
import os
import pathlib
import subprocess
import urllib.parse
import urllib.request

state = pathlib.Path(os.environ["MT_WEAKNET_STATE"])
assert os.environ["HC_SOCKET"] == "/tmp/vpn-core.sock"
panes = {}
for port in (7701, 7702, 7705):
    query = urllib.parse.urlencode(
        {"name": f"mtbench-{port}", "cwd": os.environ["VPN_FIXTURE"]}
    )
    with urllib.request.urlopen(
        "http://127.0.0.1:7702/api/herdr/create?" + query, timeout=10
    ) as res:
        panes[str(port)] = json.load(res)["paneId"]
(state / "bench-state.json").write_text(
    json.dumps({"core_env": {"HC_SOCKET": os.environ["HC_SOCKET"]}, "panes": panes})
)
script = pathlib.Path(__file__).resolve().parents[1] / "weaknet/regression.mjs"
subprocess.run(["node", script], check=True)
