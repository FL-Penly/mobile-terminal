# Rust Terminal

A mobile-optimized web terminal powered by a single Rust binary. Access your development terminal from your phone — operate AI coding tools like Claude Code, OpenCode on the go.

## Features

- Single Rust binary — zero external dependencies
- Mobile-optimized virtual keyboard (ESC, Tab, Ctrl+C, arrow keys)
- On-demand combination keys (Ctrl/Alt/Shift, letters, symbols, F1–F12)
- Expandable toolbar (▲/▼ toggle for narrow screens)
- Customizable quick command buttons
- Text input modal (easier long text input on mobile)
- Status bar (connection state, git branch, token count)
- Tmux session management (reconnect without losing context)
- Git Diff viewer (card-based, per-file hunk navigation)
- Git branch selector with checkout support
- Image paste and upload support
- Pinch-to-zoom with persistent font size
- Single-finger touch scroll in TUI apps (tmux, vim)
- iTerm2-style drag-to-select text in tmux
- Copy view for mobile: agent conversation blocks or unwrapped terminal lines
- Weak-network optimization: compressed pages/output, automatic retries, Herdr heartbeats and persistent terminal reattachment
- Predictive echo for reduced input latency
- WebGL/Canvas accelerated rendering with auto-fallback

## Quick Start

```bash
# Build and run (first run compiles the Rust binary)
./run.sh

# Or specify a shell
./run.sh bash

# Custom port
PORT=8080 ./run.sh
```

After startup, access the URL shown in terminal output from your phone.

## Prerequisites

- Rust toolchain ([install](https://rustup.rs/))
- C compiler (`build-essential` on Ubuntu, Xcode CLI tools on macOS)
- tmux for tmux mode, or herdr-core (`hc`, tested with 0.1.22) for Herdr mode

Node.js is **not** required — the frontend is pre-built and committed.

For detailed setup instructions (per-platform install commands, troubleshooting), see **[SETUP.md](SETUP.md)**.

## Herdr on this host

Open the session sidebar and select Herdr. Each Web Terminal serves its own machine. When you select a pane from the plain HTTP home page, you can bookmark or share the resulting `/#mux=herdr&pane=…` link. Opening another such link in the same tab switches panes without downloading the page again, including in Safari. Existing `/?mux=herdr&pane=…` links still open the requested pane.
A Mac installation shows the Mac's spaces; a devbox installation shows devbox's.
The service reads its local core's `herdr-app` layout document. A desktop window can
be closed while a phone lists, opens or rearranges tabs. Set `HERDR_CORE_BIN` to
select an explicit hc binary; development tests can select an isolated `HC_SESSION`
and `HC_SOCKET`.

To include a second core session on the **same host**, set
`export HERDR_LOCAL_PEER=botmux=sherlock` in the service environment (or in
`.env` when starting with `run.sh`). The left side is a connection already
registered in the service core's `hc machine ls`. The right side is its sidebar
label. When connected, the peer's workspaces appear with that label and links
use addresses such as `botmux/t1`. Ordinary local links such as `t1` still
select the default core. Configure only a same-host peer because transcript,
process and working-directory lookups use the server's filesystem.

Opening the same terminal on two clients shares the running program. Switching
mobile tabs changes the mobile selection. Once an agent terminal has been drawn
in the foreground, the phone writes its observed turn to `herdr.seen`. Connected
desktop clients receive that acknowledgement. In the background the phone
releases its attachment and leaves the program running.

## Architecture

```
Phone ──HTTP/WS──▶ Rust Server (:7682)
                    ├── WebSocket /ws     → PTY (terminal)
                    ├── GET /api/*        → Git, Tmux, CWD APIs
                    ├── POST /api/*       → Image upload
                    ├── GET /api/events   → SSE (status updates)
                    └── GET /*            → Static files (frontend)
```

Everything runs in a single process. No external dependencies at runtime.

## Configuration

```bash
cp .env.example .env
```

| Config | Description | Default |
|--------|-------------|---------|
| `PORT` | Server port | 7682 |

## Features Detail

### Weak Networks

The HTML starts with a small loading screen before the inlined application code. After eight seconds it offers a manual reload; startup errors show a retry message. It disappears when React mounts. This helps during slow downloads but cannot display before the server sends the HTML.

On secure origins where a service worker is available, navigation remains network-first. Cache writes run in the background and storage failures do not block a successful network response. The five-second timeout applies to waiting for response headers; a response body already streaming to the browser is allowed to finish.

For startup diagnosis, run `window.vibetermStartup()` in the browser console. It reports navigation timings and milestone offsets in milliseconds from navigation start: HTML shell, entry execution, React mount, first WebSocket attempt/open, and first terminal output (which may be terminal metadata, not a visible prompt). The latest mount/output snapshot is also saved in this tab's `sessionStorage` under `vibeterm:last-startup`. No probes or telemetry uploads are added, and terminal contents and URLs are not recorded. Mount/output after five seconds prints a console warning. An error before the entry executes is reported by the small HTML bootstrap instead.

Static pages use gzip and `Cache-Control: no-cache` with ETag revalidation, so reopening an unchanged page needs only a 304 response. Terminal output uses a connection-local raw-deflate stream when both ends support it; older pages and servers keep the original output protocol.

Connections retry indefinitely with backoffs of 0.5/1/2/3/5 seconds. If a connection fails before opening, time already spent connecting is deducted from the next backoff, down to zero; a connection that opened still waits the full backoff after disconnecting. Opening a socket has a 10/15/20 second timeout, and the retry count resets only after ten stable seconds. Retries pause in the background and resume when the page or network returns. Input is never queued for later replay.

Herdr mode uses heartbeats and a credit-controlled core byte stream. WebSocket output is delivered in order. Reconnecting attaches a fresh viewer to the same running terminal.

| Direction | Prefix | Payload |
|---|---|---|
| Client → server | none | Init JSON with optional `features: ["heartbeat", "deflate", "rtt"]` |
| Client → server | `0` / `1` | Input bytes / resize JSON (unchanged) |
| Client → server | `2` / `3` | Pause / resume for plain/tmux (unchanged) |
| Client → server | `4` | RTT probe |
| Server → client | `0` | Raw terminal output; error and close notices always use this prefix |
| Server → client | `4` | `hello`, Herdr heartbeat or RTT pong control JSON |
| Server → client | `5` | Raw-deflate output with a sync flush per message |

The server sends hello before output only when it accepts a requested feature. Both paths support deflate and RTT probes. Herdr also accepts heartbeats. Every mode also sends a standard WebSocket Ping every 30 seconds. See [the isolated weak-network harness](scripts/weaknet/README.md) for comparison measurements and reproduction commands.

Proactive reconnection can add recovery delay when a silent connection could otherwise survive an outage. See the [measured comparison and remaining acceptance failures](docs/weaknet-bench-20261004.md) before switching an existing service.

### Combination Keys

Open **组合键** next to the toolbar arrows when you need a shortcut. It replaces
the ordinary toolbar in the bottom area; **返回** restores the previous expanded
or collapsed toolbar. The terminal resizes above it instead of being covered.
Tap Ctrl,
Alt, or Shift, then a key **inside the panel**. Modifiers can be combined and stay
active until tapped again. You can also hold a modifier with one finger while
pressing another key. Panel arrows
and Backspace repeat while held.

For Shift+Left/Right: open the panel, select Shift, then use its arrow buttons
repeatedly; tap Shift again to release it. Letters, symbols, navigation keys, and F1–F12 are
available in the expandable rows. Existing toolbar shortcuts and text entry keep
their original behavior. Closing the panel, changing sessions, disconnecting, or
backgrounding the page clears modifier state.

The panel uses traditional xterm key sequences plus the existing Shift+Enter
compatibility sequence. Combinations requiring extended keyboard negotiation
(such as Ctrl+Shift+letter or Ctrl+Tab) are reported as unsupported instead of
silently sending a different shortcut. No input is queued for reconnection.

### Tmux Session Management

Tmux buttons in the status bar allow you to:
- Create new sessions
- Switch between sessions
- Detach to plain shell
- Kill sessions (long-press)

**Why Tmux?** Mobile browsers disconnect WebSocket when backgrounded. After reconnecting, a new shell starts. Using tmux preserves your session — just reattach after reconnection.

### Git Diff Viewer

Click the green "Diff" button in the toolbar to view Git changes in the current directory.

CWD tracking is set up automatically via the shell wrapper script. If you need manual setup:

```bash
# zsh (~/.zshrc)
precmd() { echo $PWD > /tmp/ttyd_cwd; }

# bash (~/.bashrc)
PROMPT_COMMAND='echo $PWD > /tmp/ttyd_cwd'
```

### Custom Command Buttons

The ⚙️ button in the toolbar allows you to:
- Show/hide default commands
- Add custom command buttons

Configuration is saved in browser localStorage.

### Copy View

The purple "Sel" button opens a full-screen copy view with two tabs:

- **对话 (conversation)** — for herdr panes running Claude Code or Codex. The server reads the agent's local session file (`~/.claude/projects/…` or `~/.codex/sessions/…`, identified from the foreground Claude process registration or an explicit Codex resume ID; unresolved identities use terminal history) and shows your prompts, replies, code blocks and commands as cards. Tap cards to select several; code, commands, outputs and replies also have their own copy buttons. Older blocks load as you scroll up. When herdr reports the agent as blocked, a banner links to the terminal tab, because the pending confirmation is not in the session file. This is the default for agent panes.
- **终端 (terminal)** — logical lines with soft wraps joined (xterm `isWrapped`, tmux `capture-pane -J`, core `terminal.read`), wrapped to the phone width. Drag up and down on the line-number gutter to select; dragging past an edge scrolls. After lifting your finger, drag the blue handles to adjust either end. Search and scroll-to-top paging of older history are kept.

The bottom sheet offers four formats (raw, prefixes stripped, Markdown, one line) and three actions: copy, quote the selection into the text input, or send "请解释或处理下面这段内容：…" to the agent and press Enter. The last action is disabled while the agent is blocked or when the pane is not running an agent. If the browser refuses clipboard access (common over plain HTTP), the text is shown pre-selected so you can copy it by hand.

## Desktop mouse behavior

Desktop clicks, drags, releases and wheel events use xterm's native mouse handling.
Programs that enable mouse reporting receive events in their requested protocol;
otherwise dragging selects text locally. To force local selection while reporting
is enabled, hold Option on macOS or Shift on other platforms. Full-screen state
and agent identity no longer override desktop mouse routing. Mobile touch gestures
retain their separate scrolling and keyboard behavior.

Settings → Mouse → 选中后自动复制 controls copying a local selection on mouse release
(enabled by default). It does not intercept application mouse events or read herdr's
copy preference. Clipboard failures show a message so the selection can be copied
manually. Core attachments carry terminal bytes, including mouse-mode changes.

## File Structure

```
├── run.sh               # Build & run script
├── .env.example         # Config template
├── server/
│   ├── Cargo.toml       # Rust dependencies
│   └── src/main.rs      # Unified server (WebSocket + HTTP API + static files)
└── frontend/
    ├── package.json     # Build dependencies
    ├── src/             # React + TypeScript source
    └── dist/            # Built frontend (served by Rust)
```

## API Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/ws` | WebSocket | Terminal PTY connection |
| `/api/health` | GET | Health check |
| `/api/client-tty` | GET | Current client TTY |
| `/api/cwd` | GET | Current working directory |
| `/api/diff` | GET | Git diff data |
| `/api/git/branches` | GET | List branches |
| `/api/git/checkout` | GET | Checkout branch |
| `/api/tmux/list` | GET | List tmux sessions |
| `/api/tmux/switch` | GET | Switch tmux session |
| `/api/tmux/create` | GET | Create tmux session |
| `/api/tmux/kill` | GET | Kill tmux session |
| `/api/tmux/detach` | GET | Detach from tmux |
| `/api/tmux/page-up` | GET | Terminal history, `before` = rows already loaded (0 = newest) |
| `/api/herdr/page-up` | GET | Paged history from the local core terminal |
| `/api/herdr/seen` | POST | Acknowledge the displayed turn of a local terminal |
| `/api/herdr/transcript` | GET | Agent conversation blocks for `pane`, paged with `before`/`session` |
| `/api/herdr/paste` | POST | Bracketed paste into a pane; `submit: true` also presses Enter |
| `/api/events` | GET | SSE status stream |
| `/api/upload-image` | POST | Upload image file |
