#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
openssl req -x509 -newkey rsa:2048 -nodes -keyout /tmp/vpn-lab.key -out /tmp/vpn-lab.crt -days 1 -subj /CN=vpn.test 2>/dev/null
node tls.cjs &
sleep .25
for r in 1 2 3; do
  VPN_ORDER=$([[ $r == 2 ]] && echo '7702,7701' || echo '7701,7702') node reopen.cjs
  mv "$VPN_RESULTS/reopen.json" "$VPN_RESULTS/reopen-$r.json"
  for port in 7701 7702; do curl -fsS -X DELETE "http://127.0.0.1:8474/proxies/document$port" >/dev/null; done
done
