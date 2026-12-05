#!/usr/bin/env bash
# Linux private network, mount and PID namespaces. All descendants disappear
# with namespace init. Run build commands separately in experiment worktrees.
set -euo pipefail
: "${LAB:?absolute experiment directory with base/ and candidate/ worktrees}"
: "${VPN_RESULTS:?new output directory}" "${TOXIPROXY_BIN:?toxiproxy-server v2.12.0}" "${PLAYWRIGHT_CORE_PATH:?playwright-core directory}"
for tree in "$LAB/base" "$LAB/candidate"; do
  test -f "$tree/.git" && test -x "$tree/server/target/release/rust-terminal" || exit 2
done
mkdir -m 700 "$VPN_RESULTS"
mkdir -p "$VPN_RESULTS"/{tmp,state/run,state/logs,home,fixture}
chmod 700 "$VPN_RESULTS/state/run"
git -C "$VPN_RESULTS/fixture" init -q
hcbin=$(command -v hc)
export VPN_CLAUDE_BIN=$(command -v claude || true)
export VPN_CODEX_BIN=$(command -v codex || true)
cores=$(python3 -c 'import os; print(",".join(map(str,sorted(os.sched_getaffinity(0))[:2])))')
runner=$(realpath "$(dirname "$0")")
exec nice -n 12 taskset -c "$cores" unshare -Urnmpf --mount-proc --kill-child --propagation private bash -eu -c '
results=$1
lab=$2
playwright=$3
proxy=$4
runner=$5
hcbin=$6
dist=$7
shift 7
mount --bind "$results/tmp" /tmp
ip link set lo up
cd "$results/fixture"
exec env -i \
  LANG=C.UTF-8 TERM=xterm-256color SHELL=/bin/bash HOME="$results/home" \
  PATH="$(dirname "$hcbin"):/usr/local/bin:/usr/bin:/bin" \
  HC_SOCKET=/tmp/vpn-core.sock HC_SESSION=vpn-perf \
  XDG_CONFIG_HOME="$results/state/config" XDG_DATA_HOME="$results/state/data" \
  XDG_STATE_HOME="$results/state/xdg" XDG_RUNTIME_DIR="$results/state/run" XDG_CACHE_HOME="$results/state/cache" \
  TOKIO_WORKER_THREADS=2 RUST_TERMINAL_TMUX_SOCKET=mtbench \
  RUST_TERMINAL_TTY_FILE=/tmp/vpn-tty RUST_TERMINAL_CWD_FILE=/tmp/vpn-cwd \
  MT_WEAKNET_STATE="$results/state" MT_WEAKNET_ROOT="$lab/candidate" VPN_FIXTURE="$results/fixture" \
  VPN_CLAUDE_BIN="$VPN_CLAUDE_BIN" VPN_CODEX_BIN="$VPN_CODEX_BIN" LAB="$lab" VPN_RESULTS="$results" \
  PLAYWRIGHT_CORE_PATH="$playwright" TOXIPROXY_BIN="$proxy" VPN_DIST="$dist" \
  bash "$runner/services.sh" "$@"
' bash "$VPN_RESULTS" "$LAB" "$PLAYWRIGHT_CORE_PATH" "$TOXIPROXY_BIN" "$runner" "$hcbin" "${VPN_DIST:-$LAB/candidate/frontend/dist}" "$@"
