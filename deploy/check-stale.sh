#!/usr/bin/env bash
# check-stale.sh — is any running pool service on older code than the tree?
#
# Incident 2026-08-14: the accounting service ran for two days on code from
# before two critical nonce fixes and silently wrote off two won mainnet
# blocks (~1,605 CKB) as orphans. Node caches modules at require() time, so
# editing and committing a fix does nothing to a process already running.
# Nothing in the system could see the difference: clean tree, green CI.
#
# Run after every deploy, and from cron.
#
#   exit 0  every service reports the tree commit
#   exit 1  a service is running other code, or is too old to say (the incident)
#   exit 2  usage / not a git checkout
#   exit 3  a service could not be reached, so nothing could be verified
#
# 1 and 3 are deliberately different. Running this straight after
# `systemctl restart` used to report every service UNREACHABLE — systemd returns
# when it has started the unit, not when node has bound its port — under the
# same "silently discards won blocks" wording as a real staleness incident. A
# check that cries wolf on its own documented workflow stops being believed, so
# unreachable services now get a readiness window and their own finding.
#
#   deploy/check-stale.sh                 # check localhost defaults
#   POOL_METRICS_URLS="http://host:9101/metrics,..." deploy/check-stale.sh
#   POOL_CHECK_READY_SECS=60 deploy/check-stale.sh   # longer restart window
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HEAD_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"

# services exposing pool_build_info on a Prometheus endpoint. The edge (:8082)
# belongs here as much as the other two: it decides which shares get credited,
# and until it served build info a silently failed edge deploy was undetectable.
URLS="${POOL_METRICS_URLS:-http://127.0.0.1:8082/metrics,http://127.0.0.1:9101/metrics,http://127.0.0.1:9102/metrics,http://127.0.0.1:9103/metrics}"

if [ "$HEAD_SHA" = "unknown" ]; then
  echo "cannot resolve repo HEAD at $REPO_ROOT — is this a git checkout?" >&2
  exit 2
fi

echo "tree HEAD: $HEAD_SHA"
stale=0
unreachable=0
checked=0

# One deadline for the whole run, not per URL: a restart brings every service
# back at roughly the same time, so the first one to answer has already paid
# the wait for the rest, and a genuinely dead endpoint fails fast afterwards.
READY_SECS="${POOL_CHECK_READY_SECS:-20}"
READY_DEADLINE=$(( $(date +%s) + READY_SECS ))

# Only an EMPTY reply is retried. A service that answers is judged immediately,
# so a genuinely stale one is still reported without waiting.
fetch_metrics() {
  local url="$1" body=""
  while :; do
    body="$(curl -s -m 5 "$url" 2>/dev/null)"
    [ -n "$body" ] && { printf '%s' "$body"; return 0; }
    [ "$(date +%s)" -ge "$READY_DEADLINE" ] && return 1
    sleep 0.5
  done
}

IFS=',' read -ra LIST <<< "$URLS"
for url in "${LIST[@]}"; do
  url="$(echo "$url" | xargs)"   # trim
  [ -z "$url" ] && continue

  if ! body="$(fetch_metrics "$url")"; then
    echo "  UNREACHABLE  $url  (no reply within ${READY_SECS}s)"
    unreachable=$((unreachable + 1))
    continue
  fi

  line="$(echo "$body" | grep '^pool_build_info{' | head -1)"
  if [ -z "$line" ]; then
    # a service too old to report its build is, by definition, stale
    echo "  NO STAMP     $url  (predates build-info — restart it)"
    stale=$((stale + 1))
    continue
  fi

  commit="$(echo "$line" | sed -n 's/.*commit="\([^"]*\)".*/\1/p')"
  started="$(echo "$line" | sed -n 's/.*started_at="\([^"]*\)".*/\1/p')"
  checked=$((checked + 1))

  if [ "$commit" = "$HEAD_SHA" ]; then
    echo "  ok           $url  ${commit:0:7}  (started $started)"
  else
    echo "  STALE        $url  running ${commit:0:7}, tree is ${HEAD_SHA:0:7}  (started $started)"
    stale=$((stale + 1))
  fi
done

# Staleness first: it is the incident condition, and it outranks not being able
# to reach some other service.
if [ "$stale" -ne 0 ]; then
  echo
  echo "STALE SERVICES DETECTED — restart them before trusting their output." >&2
  echo "A stale accounting service silently discards won blocks." >&2
  exit 1
fi

if [ "$unreachable" -ne 0 ]; then
  echo
  echo "$unreachable service(s) UNREACHABLE — nothing verified for them." >&2
  echo "Not the same as stale: they may be down, or still starting." >&2
  echo "Raise POOL_CHECK_READY_SECS (currently ${READY_SECS}s) if a restart is slow." >&2
  exit 3
fi

echo "all $checked service(s) current"
