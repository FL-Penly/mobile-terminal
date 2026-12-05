#!/usr/bin/env bash
set -eu
runner=$(cd "$(dirname "$0")" && pwd)
HERDR_CORE_BIN="$runner/core-trace.py" "$LAB/candidate/server/target/release/rust-terminal" --port 7704 --shell bash --static-dir "$VPN_DIST" > "$VPN_RESULTS/traced.log" 2>&1 &
node "$runner/tap.cjs" &
sleep .5
VPN_TRACE=1 node "$runner/browser.cjs" 7702 P2 "$VPN_RESULTS/trace.json" saturation 8
