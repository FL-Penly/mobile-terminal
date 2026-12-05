#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
openssl req -x509 -newkey rsa:2048 -nodes -keyout /tmp/vpn-lab.key -out /tmp/vpn-lab.crt -days 1 -subj /CN=vpn.test 2>/dev/null
node tls.cjs &
for transport in http https; do
  for port in 7701 7702; do
    VPN_TRANSPORT="$transport" node browser.cjs "$port" P2 "$VPN_RESULTS/$transport-$port.json" access 40 || true
  done
done
