#!/usr/bin/env bash
# set-edge-secret.sh — provision the shared X-Pool-Edge secret on both halves.
#
# The Worker is the only public face of the API; the origin behind the tunnel
# is on a publicly resolvable hostname, and Cloudflare's proxy in front of it
# is a CDN, not an access control. This secret is what actually stops a request
# reaching the origin without passing the Worker's allowlist, rate limiter and
# cache. It must be byte-identical in two places:
#
#   Worker : a Wrangler SECRET named EDGE_SECRET
#   origin : POOL_EDGE_SECRET, read by pool-api
#
# If they differ, the Worker gets 403 from its own origin and the public API is
# down — so this script sets both from one generated value rather than leaving
# an operator to copy it across by hand.
#
# Run it BEFORE the tunnel hostname exists (RUNBOOK §8b step 3). Doing it after
# leaves a window where the origin — including GET /, the operator dashboard
# with untruncated miner addresses — answers anyone on the internet.
#
#   deploy/set-edge-secret.sh --dry-run   # show what would happen, write nothing
#   deploy/set-edge-secret.sh             # provision both halves
#   deploy/set-edge-secret.sh --rotate    # replace an existing secret
#
# The value is never printed, never passed as an argument (so it stays out of
# /proc/*/cmdline and shell history) and is written 0600 root-only. To read it
# back for a manual curl: sudo cat /etc/wyltek-pool/edge-secret.conf
set -euo pipefail

# Test seams — these only redirect where the two files land, and default to the
# real locations. They do not weaken anything the script writes.
SECRET_FILE="${POOL_EDGE_SECRET_FILE:-/etc/wyltek-pool/edge-secret.conf}"
DROPIN_DIR="${POOL_API_DROPIN_DIR:-/etc/systemd/system/pool-api.service.d}"

DRY_RUN=0
ROTATE=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --rotate)  ROTATE=1 ;;
    *) echo "usage: deploy/set-edge-secret.sh [--dry-run] [--rotate]" >&2; exit 2 ;;
  esac
done

# The Worker half is provisioned from worker/, so the script has to be run from
# a checkout that has one.
if [ ! -d worker ]; then
  echo "no worker/ directory here — run this from the repository root" >&2
  exit 2
fi

# Rotating is a two-sided change: if the origin is updated and the Worker write
# then fails, the public API 403s until they match again. Never do it by accident.
if [ -e "$SECRET_FILE" ] && [ "$ROTATE" -ne 1 ]; then
  echo "$SECRET_FILE already exists — refusing to replace it." >&2
  echo "A half-rotated pair takes the public API down until both sides match." >&2
  echo "Re-run with --rotate if you intend to replace it." >&2
  exit 1
fi

echo "origin half : $SECRET_FILE  (0600 root, referenced by an EnvironmentFile drop-in)"
echo "worker half : EDGE_SECRET via wrangler, from worker/"

if [ "$DRY_RUN" -eq 1 ]; then
  echo
  echo "dry run — nothing written. Re-run without --dry-run to provision."
  exit 0
fi

command -v openssl >/dev/null || { echo "openssl not found — needed to generate the secret" >&2; exit 2; }

# 32 bytes of hex. Generated once, into a variable, and never echoed.
SECRET="$(openssl rand -hex 32)"

# --- origin half -----------------------------------------------------------
# Written via a 0600 temp file and installed, so the value is never briefly
# world-readable and never appears in a command line.
TMP="$(mktemp)"
chmod 600 "$TMP"
trap 'rm -f "$TMP"' EXIT
printf 'POOL_EDGE_SECRET=%s\n' "$SECRET" > "$TMP"

sudo install -d -m 0755 "$(dirname "$SECRET_FILE")"
sudo install -m 0600 -o root -g root "$TMP" "$SECRET_FILE"
echo "wrote $SECRET_FILE"

# The drop-in carries only a reference, never the value — same convention as
# the database credential in /etc/wyltek-pool/db.conf.
sudo install -d -m 0755 "$DROPIN_DIR"
printf '[Service]\nEnvironmentFile=%s\n' "$SECRET_FILE" | sudo tee "$DROPIN_DIR/edge-secret.conf" >/dev/null
echo "wrote $DROPIN_DIR/edge-secret.conf"

sudo systemctl daemon-reload
sudo systemctl restart pool-api
echo "restarted pool-api"

# --- verify the origin half before touching the Worker ---------------------
# A secret that is on disk but not in the running process is the failure mode
# worth catching here (unit edited, never reloaded).
sleep 2
# The authenticated probe reads its header from a 0600 curl config rather than
# an -H argument: an argument would put the secret in /proc/<pid>/cmdline, where
# any local user's `ps` can read it for the life of the request.
CURLCFG="$(mktemp)"
chmod 600 "$CURLCFG"
trap 'rm -f "$TMP" "$CURLCFG"' EXIT
printf 'header = "X-Pool-Edge: %s"\n' "$SECRET" > "$CURLCFG"

NOAUTH="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:8083/api/v1/pool || true)"
AUTHED="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 --config "$CURLCFG" http://127.0.0.1:8083/api/v1/pool || true)"
echo "origin check: without header $NOAUTH (want 403), with header $AUTHED (want 200)"
if [ "$NOAUTH" != "403" ] || [ "$AUTHED" != "200" ]; then
  echo "origin gate is not behaving — STOPPING before the Worker half." >&2
  echo "The secret is on disk; check 'systemctl show -p Environment pool-api'." >&2
  exit 1
fi

# --- worker half -----------------------------------------------------------
# printf without a trailing newline: wrangler stores stdin verbatim, and a
# stray \n here would make the two halves differ by one byte — which presents
# as the Worker 403ing against its own origin, with both values "looking" right.
echo "provisioning the Worker secret (wrangler may prompt for login)..."
( cd worker && printf '%s' "$SECRET" | npx wrangler secret put EDGE_SECRET )

echo
echo "both halves set. Next: RUNBOOK §8b step 4 (start the tunnel)."
echo "To read the value back for a manual curl: sudo cat $SECRET_FILE"
