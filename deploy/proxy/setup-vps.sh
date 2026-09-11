#!/usr/bin/env bash
# setup-vps.sh — one-shot TCP reverse proxy setup on a fresh VPS.
#
# Run ON THE VPS (as root). Requirements: Debian/Ubuntu, a WireGuard/Tailscale
# tunnel already established to the home edge host.
#
#   TUNNEL_IP=100.101.191.21 ./setup-vps.sh
#
# Then:
#   - DNS: au.wyltekpool.com → <this VPS public IP>  (grey cloud — the free
#     Cloudflare plan proxies HTTP only, and stratum is raw TCP)
#   - HOME FIREWALL: allow :3333 ONLY from this VPS's tunnel IP
#   - restart the home edge if you enable PROXY protocol (see below)
#
# NGINX LAYOUT, and why it is not the obvious one. Verified against a real
# ubuntu:24.04 container on 2026-09-11, because the first version of this
# script could not work and nobody had run it:
#
#   * Ubuntu's nginx.conf includes conf.d/ from INSIDE the http{} block, so a
#     stream{} block dropped in there is illegal. The server block therefore
#     lives in its own stream.d/ directory, included from a TOP-LEVEL stream{}.
#   * Ubuntu builds stream as a DYNAMIC module (--with-stream=dynamic); a plain
#     `apt install nginx` does not load it, and every stream directive then
#     fails as "unknown directive". libnginx-mod-stream supplies it.
set -euo pipefail

TUNNEL_IP="${TUNNEL_IP:?set TUNNEL_IP to the home edge host on the tunnel (e.g. its Tailscale IP)}"
LISTEN_PORT="${LISTEN_PORT:-3333}"
STREAM_DIR=/etc/nginx/stream.d

apt-get update -qq
# libnginx-mod-stream is NOT optional on Debian/Ubuntu — see header.
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx libnginx-mod-stream

mkdir -p "$STREAM_DIR"

# No wrapping stream{} here: this file is included FROM one.
cat > "$STREAM_DIR/pool-stream.conf" <<EOF
# per-IP connection limit at the proxy (miners appear as this VPS to the edge)
limit_conn_zone \$binary_remote_addr zone=miners:10m;
server {
  listen ${LISTEN_PORT};
  proxy_pass ${TUNNEL_IP}:3333;
  proxy_timeout 300s;
  proxy_connect_timeout 5s;
  limit_conn miners 8;
  # PROXY protocol: send the real miner IP to the edge. Requires
  # "proxyProtocol": true in the edge config, which makes the edge demand a
  # PROXY header from EVERY connection — so enabling this breaks any miner
  # connecting to the edge directly (the K7 on the LAN). Off by default.
  # proxy_protocol on;
}
EOF

# Top-level stream{} include. Guarded: a re-run must not nest a second block,
# which nginx rejects outright.
if ! grep -q "stream.d/\*.conf" /etc/nginx/nginx.conf; then
  printf '\nstream {\n    include %s/*.conf;\n}\n' "$STREAM_DIR" >> /etc/nginx/nginx.conf
fi

# Test BEFORE restarting: a bad config should fail this script, not take the
# proxy down. set -e turns a failed test into an abort.
nginx -t
systemctl restart nginx

# ufw (if enabled): open the stratum port
ufw allow "${LISTEN_PORT}/tcp" 2>/dev/null || true

echo "✔ TCP proxy listening on :${LISTEN_PORT} → ${TUNNEL_IP}:3333"
echo "✔ Point DNS: au.wyltekpool.com → $(hostname -I | awk '{print $1}') (grey cloud)"
echo "✔ Home firewall: allow :3333 only from this VPS tunnel IP"
echo
echo "Verify from anywhere:"
echo "  printf '{\"id\":1,\"method\":\"mining.subscribe\",\"params\":[\"test\"]}\\n' | nc au.wyltekpool.com ${LISTEN_PORT}"
echo "  (expect a JSON subscribe result, then a mining.set_target notify)"
