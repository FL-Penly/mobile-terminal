#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
"$LAB/base/server/target/release/rust-terminal" --port 7703 --shell bash --static-dir "$VPN_DIST" > "$VPN_RESULTS/mixed3.log" 2>&1 &
old_server=$!
"$LAB/candidate/server/target/release/rust-terminal" --port 7704 --shell bash --static-dir "$LAB/base/frontend/dist" > "$VPN_RESULTS/mixed4.log" 2>&1 &
new_server=$!
trap 'kill "$old_server" "$new_server" 2>/dev/null || true; wait' EXIT
node mixed.cjs
