#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
export VPN_UPDATE_DIR=/tmp/vpn-update
cp -a "$VPN_DIST" "$VPN_UPDATE_DIR"
"$LAB/candidate/server/target/release/rust-terminal" --port 7704 --shell bash --static-dir "$VPN_UPDATE_DIR" > "$VPN_RESULTS/update-server.log" 2>&1 &
openssl req -x509 -newkey rsa:2048 -nodes -keyout /tmp/vpn-lab.key -out /tmp/vpn-lab.crt -days 1 -subj /CN=vpn.test 2>/dev/null
node tls.cjs &
sleep .25
node sw-check.cjs
