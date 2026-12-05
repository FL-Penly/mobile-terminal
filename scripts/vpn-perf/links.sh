#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
profiles=( "${@}" )
if (( ${#profiles[@]} == 0 )); then profiles=(P2 P1 P0); fi
for round in 1 2 3; do
  for profile in "${profiles[@]}"; do
    ports='7701 7702'
    if [[ $round == 2 ]]; then ports='7702 7701'; fi
    for port in $ports; do
      for scene in saturation outages; do
        node browser.cjs "$port" "$profile" "$VPN_RESULTS/r$round-$profile-$port-$scene.json" "$scene" 8
      done
    done
  done
done
