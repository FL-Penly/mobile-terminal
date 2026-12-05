#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
for round in 1 2 3; do
  ports='7701 7702'
  if [[ $round == 2 ]]; then ports='7702 7701'; fi
  for port in $ports; do
    node browser.cjs "$port" "$1" "$VPN_RESULTS/r$round-$1-$port.json" flashes 8
  done
done
