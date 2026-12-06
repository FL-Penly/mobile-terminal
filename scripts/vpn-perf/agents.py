"""Exercise real agent TUIs against deterministic replies on loopback."""

import argparse
import http.server
import json
import os
import pathlib
import shlex
import subprocess
import sys
import threading
import time

parser = argparse.ArgumentParser(description=__doc__)
mode = parser.add_mutually_exclusive_group()
mode.add_argument("--transcript", action="store_true", help="measure transcript reads in the Claude fixture")
mode.add_argument("--codex-resume", action="store_true", help="measure transcript reads in a resumed Codex session")
options = parser.parse_args()
root = pathlib.Path(os.environ["VPN_RESULTS"])
home = pathlib.Path.home()
fixture = str(pathlib.Path(os.environ["VPN_FIXTURE"]).resolve())
os.chdir(fixture)
assert os.environ["HC_SOCKET"] == "/tmp/vpn-core.sock"
requests = []


class LocalProvider(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, data):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        body = json.dumps(data).encode()
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.reply({"data": [{"id": "gpt-5.2", "object": "model"}]})

    def do_POST(self):
        data = json.loads(
            self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}"
        )
        requests.append(self.path)
        if "count_tokens" in self.path:
            return self.reply({"input_tokens": 30})
        anth = "messages" in self.path
        if not anth and "responses" not in self.path:
            return self.reply({})
        marker = "PRIVATE AGENT FIXTURE DONE"
        model = data.get("model", "gpt-5.2")
        txt = "\n".join(f"fixture row {i:04d}" for i in range(80)) + "\n" + marker
        item = {
            "id": "msg_lab",
            "type": "message",
            "role": "assistant",
            "status": "completed",
            "content": [{"type": "output_text", "text": txt, "annotations": []}],
        }
        if not data.get("stream"):
            return self.reply(
                {
                    "id": "msg_lab",
                    "model": model,
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "text", "text": txt}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 20, "output_tokens": 160},
                }
            )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def event(name, body):
            body = dict(type=name, **body)
            self.wfile.write(f"event: {name}\ndata: {json.dumps(body)}\n\n".encode())
            self.wfile.flush()

        if anth:
            event(
                "message_start",
                {
                    "message": {
                        "type": "message",
                        "id": "msg_lab",
                        "role": "assistant",
                        "model": model,
                        "content": [],
                        "stop_reason": None,
                        "usage": {"input_tokens": 20, "output_tokens": 0},
                    }
                },
            )
            event(
                "content_block_start",
                {"index": 0, "content_block": {"type": "text", "text": ""}},
            )
            event(
                "content_block_delta",
                {"index": 0, "delta": {"type": "text_delta", "text": txt}},
            )
            event("content_block_stop", {"index": 0})
            event(
                "message_delta",
                {
                    "delta": {"stop_reason": "end_turn", "stop_sequence": None},
                    "usage": {"output_tokens": 160},
                },
            )
            event("message_stop", {})
        else:
            resp = {
                "id": "resp_lab",
                "object": "response",
                "created_at": int(time.time()),
                "model": model,
                "status": "in_progress",
                "output": [],
            }
            event("response.created", {"response": resp})
            event(
                "response.output_item.added",
                {
                    "output_index": 0,
                    "item": dict(item, status="in_progress", content=[]),
                },
            )
            event(
                "response.output_text.delta",
                {
                    "item_id": "msg_lab",
                    "output_index": 0,
                    "content_index": 0,
                    "delta": txt,
                },
            )
            event("response.output_item.done", {"output_index": 0, "item": item})
            event(
                "response.completed",
                {
                    "response": dict(
                        resp,
                        status="completed",
                        output=[item],
                        usage={
                            "input_tokens": 20,
                            "output_tokens": 160,
                            "total_tokens": 180,
                        },
                    )
                },
            )


def hc(*args):
    return json.loads(subprocess.check_output(["hc", *args]))


def rpc(method, params):
    req = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
    reply = json.loads(
        subprocess.check_output(
            ["hc", "connect"], input=json.dumps(req) + "\n", text=True
        )
    )
    return reply["result"]


def register(pane, kind):
    doc = rpc("doc.get", {"name": "herdr-app"})
    layout = doc.get("value") or {"spaces": []}
    tab = {
        "id": "tab-" + kind,
        "name": kind,
        "root": {
            "type": "row",
            "children": [{"type": "block", "content": {"terminal": pane}}],
        },
    }
    layout["spaces"].append(
        {"id": "space-" + kind, "name": kind, "folder": fixture, "tabs": [tab]}
    )
    rpc("doc.set", {"name": "herdr-app", "version": doc["version"], "value": layout})


def screen(pane):
    return subprocess.check_output(["hc", "read", pane], text=True)


server = http.server.ThreadingHTTPServer(("127.0.0.1", 7790), LocalProvider)
threading.Thread(target=server.serve_forever, daemon=True).start()
(home / ".codex").mkdir(exist_ok=True)
(home / ".codex/config.toml").write_text(f'''model = "gpt-5.2"
model_provider = "lab"
[model_providers.lab]
name = "Lab"
base_url = "http://127.0.0.1:7790/v1"
wire_api = "responses"
[projects."{fixture}"]
trust_level = "trusted"
''')
if options.codex_resume:
    subprocess.run([sys.executable, pathlib.Path(__file__).with_name("codex-resume.py")], check=True)
    raise SystemExit

key = "local-fixture-only"
(home / ".claude.json").write_text(
    json.dumps(
        {
            "hasCompletedOnboarding": True,
            "lastOnboardingVersion": "2.1.337",
            "theme": "dark",
            "customApiKeyResponses": {"approved": [key], "rejected": []},
            "projects": {fixture: {"hasTrustDialogAccepted": True}},
        }
    )
)

codex = shlex.quote(os.environ["VPN_CODEX_BIN"])
claude = shlex.quote(os.environ["VPN_CLAUDE_BIN"])
commands = {
    "codex": f"{codex} -c check_for_update_on_startup=false 'print the fixture marker'",
    "claude": f"env ANTHROPIC_BASE_URL=http://127.0.0.1:7790 ANTHROPIC_API_KEY={key} CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 {claude} --model sonnet 'print the fixture marker'",
}
results = {}
for kind, cmd in commands.items():
    if options.transcript:
        if kind != "claude":
            continue
        # Keep the TUI as the foreground process for PID-based session discovery.
        cmd = "exec " + cmd
    start = len(requests)
    pane = hc("run", "--bg", cmd)["address"]
    for _ in range(35):
        time.sleep(0.4)
        text = screen(pane)
        if "PRIVATE AGENT FIXTURE DONE" in text:
            break
        if hc("get", pane)["state"] != "live":
            break
        if options.transcript and "❯ No, exit" in text and "Yes, I trust this folder" in text:
            hc("keys", pane, "down")
            hc("keys", pane, "enter")
            continue
        if any(
            s in text
            for s in [
                "trust this folder",
                "Trust this folder",
                "trust the files",
                "Yes, use this",
                "Enter to continue",
                "Press enter to continue",
            ]
        ):
            hc("keys", pane, "enter")
    results[kind] = {
        "pane": pane,
        "requests": requests[start:],
        "screen": text[-2500:],
        "marker": "PRIVATE AGENT FIXTURE DONE" in text,
    }
    if results[kind]["marker"]:
        register(pane, kind)
        if options.transcript:
            subprocess.run(
                ["python3", str(pathlib.Path(__file__).with_name("transcript-read.py")), pane],
                check=True,
            )
        else:
            url = f"http://127.0.0.1:7702/?mux=herdr&pane={pane}"
            subprocess.run(
                [
                    "node",
                    str(pathlib.Path(__file__).with_name("agent-view.cjs")),
                    url,
                    str(root / (kind + "-view.json")),
                ],
                check=True,
            )
    if results[kind]["marker"] and os.environ.get("VPN_HISTORY_PROBE"):
        with (root / (kind + "-history.json")).open("w") as output:
            subprocess.run(
                ["python3", str(pathlib.Path(__file__).with_name("attach.py")), pane],
                stdout=output,
                timeout=20,
                check=True,
            )
    if hc("get", pane)["state"] == "live":
        hc("kill", pane)
    (root / "agents.json").write_text(json.dumps(results, indent=2))

if not all(entry["marker"] for entry in results.values()):
    raise RuntimeError("Agent fixture did not reach the final marker")
