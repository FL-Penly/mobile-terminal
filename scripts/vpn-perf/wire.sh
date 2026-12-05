#!/usr/bin/env bash
set -eu
runner=$(cd "$(dirname "$0")" && pwd)
HERDR_CORE_BIN="$runner/core-trace.py" VPN_CAPTURE_RAW=1 "$LAB/candidate/server/target/release/rust-terminal" --port 7704 --shell bash --static-dir "$VPN_DIST" > "$VPN_RESULTS/traced.log" 2>&1 &
sleep .5
node "$runner/wire.cjs"
