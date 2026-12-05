#!/usr/bin/env bash
set -eu
: "${VPN_FIXTURE:?run inside lab.sh}" "${VPN_RESULTS:?}"
cd "$VPN_FIXTURE"
runner=$(dirname "$(realpath "$0")")
for program in shell log vim; do
  case "$program" in
    shell) cmd=bash ;;
    log) cmd="python3 '$runner/workload.py' '$VPN_RESULTS/history.remote'" ;;
    vim) cmd="vim -Nu NONE -i NONE" ;;
  esac
  pane=$(hc run --bg "$cmd" | python3 -c 'import json,sys;print(json.load(sys.stdin)["address"])')
  sleep 0.5
  timeout 20 python3 "$runner/attach.py" "$pane" > "$VPN_RESULTS/$program-history.json"
  hc kill "$pane" > /dev/null
done
VPN_HISTORY_PROBE=1 python3 "$runner/agents.py"
