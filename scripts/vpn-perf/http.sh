#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
for round in 1 2 3; do
  ports='7701 7702'
  if [[ $round == 2 ]]; then ports='7702 7701'; fi
  for port in $ports; do
    VPN_TRANSPORT=http node browser.cjs "$port" P2 "$VPN_RESULTS/r$round-http-$port.json" access 2200
  done
done
