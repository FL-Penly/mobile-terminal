#!/usr/bin/env bash
set -euo pipefail
test "$$" = 1
test "$(ip -o link show | wc -l)" = 1
{
  taskset -pc $$
  hc --version
  node --version
  /opt/google/chrome/chrome --version
  sha256sum "$LAB/base/server/target/release/rust-terminal" "$LAB/candidate/server/target/release/rust-terminal" \
    "$LAB/base/frontend/dist/index.html" "$VPN_DIST/index.html" "$VPN_DIST/sw.js"
} > "$VPN_RESULTS/versions.txt"
hc server start > "$VPN_RESULTS/core-start.json"
"$TOXIPROXY_BIN" -host 127.0.0.1 > "$VPN_RESULTS/proxy.log" 2>&1 &
for variant in base candidate; do
  port=7701
  dist="$LAB/base/frontend/dist"
  if [[ $variant == candidate ]]; then port=7702; dist="$VPN_DIST"; fi
  "$LAB/$variant/server/target/release/rust-terminal" --port "$port" --shell bash --static-dir "$dist" > "$VPN_RESULTS/$variant.log" 2>&1 &
  echo "$!" > "$VPN_RESULTS/$variant.pid"
done
for port in 7701 7702 8474; do
  route=api/health
  [[ $port = 8474 ]] && route=version
  curl -fsS --retry 25 --retry-connrefused --retry-delay 1 "http://127.0.0.1:$port/$route" > /dev/null
done
ss -lntp > "$VPN_RESULTS/listeners.txt"
"$@"
