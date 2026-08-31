#!/usr/bin/env bash
# stamp-commit.sh — record which commit a copy deployment is running.
#
# A tree exported with `git archive` has no .git, so src/common/build-info.js
# falls back to a DEPLOYED_COMMIT file at the tree root. Writing that file is
# the step that has now failed twice:
#
#   2026-08-14  no stamp at all — services could not report their commit, and
#               check-stale.sh read them as un-stamped, therefore stale.
#   2026-08-31  stamped by hand as `git rev-parse <ref> > .../DEPLOYED_COMMIT`.
#               The shell truncates the target when it sets up the redirect,
#               BEFORE running the command, so a rev-parse that failed (wrong
#               cwd — no .git there, nothing on stdout, message on stderr) left
#               a zero-byte stamp and destroyed the previous good one.
#
# So: resolve first, validate, write to a temp file, then rename into place.
# Nothing touches DEPLOYED_COMMIT unless a well-formed sha is already in hand.
#
#   deploy/stamp-commit.sh /opt/wyltek-pool           # stamp HEAD
#   deploy/stamp-commit.sh /opt/wyltek-pool fc55063   # stamp a specific ref
set -uo pipefail

TREE="${1:-}"
REF="${2:-HEAD}"

if [ -z "$TREE" ]; then
  echo "usage: deploy/stamp-commit.sh <deployed-tree> [ref]" >&2
  exit 2
fi

# The ref is resolved against the REPO this script lives in, never the caller's
# cwd — running it from inside the deployed tree is the normal case, and that
# tree has no .git. This is the 2026-08-31 failure, removed by construction.
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ ! -d "$TREE" ]; then
  echo "no such deployed tree: $TREE" >&2
  exit 2
fi

SHA="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "${REF}^{commit}" 2>/dev/null)"
if ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "cannot resolve '$REF' to a commit in $REPO_ROOT — stamp unchanged" >&2
  exit 1
fi

TMP="$TREE/.DEPLOYED_COMMIT.$$"
# shellcheck disable=SC2064
trap "rm -f '$TMP'" EXIT

if ! printf '%s\n' "$SHA" > "$TMP"; then
  echo "cannot write into $TREE — stamp unchanged" >&2
  exit 1
fi

# rename is atomic within a filesystem: readers see the old stamp or the new
# one, never a partial write, and never the empty file a redirect would leave
if ! mv -f "$TMP" "$TREE/DEPLOYED_COMMIT"; then
  echo "cannot replace $TREE/DEPLOYED_COMMIT — stamp unchanged" >&2
  exit 1
fi

echo "stamped $TREE with $SHA"
