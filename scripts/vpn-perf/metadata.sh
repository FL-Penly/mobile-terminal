#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
for r in 1 2 3; do
  arms="0 1"
  if [[ $r == 2 ]]; then arms="1 0"; fi
  for arm in $arms; do
    VPN_DEFER_META="$arm" node browser.cjs 7702 P2 "$VPN_RESULTS/r$r-defer-$arm.json" metadata 8
  done
done
