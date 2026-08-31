'use strict';
/**
 * build-info.js — which commit is this process actually running?
 *
 * Why (incident 2026-08-14): the accounting service ran for two days on code
 * from before two critical nonce fixes. Node caches modules at require() time,
 * so "committed the fix" and "the fix is running" are different claims and
 * nothing in the system could tell them apart — the working tree was clean,
 * CI was green, and the service was quietly discarding won blocks.
 *
 * Resolving the commit AT STARTUP (not lazily) is the point: it captures the
 * tree as it was when the modules were loaded, so a later `git pull` cannot
 * make a stale process look current.
 *
 * Reads the git directory directly — no child processes, no git dependency at
 * runtime, safe when the deployment is a plain copy (returns null).
 */

const fs = require('node:fs');
const path = require('node:path');

const SHA_RE = /^[0-9a-f]{40}$/;

/**
 * Locate the git directories for a checkout.
 *
 * In a normal checkout `.git` is a directory and is its own common dir. In a
 * LINKED WORKTREE `.git` is a file containing `gitdir: <path>`; HEAD lives in
 * that per-worktree gitdir while refs live in the common dir it names via its
 * `commondir` file. Missing this makes a worktree deployment report
 * commit=unknown, which check-stale.sh reads as an un-stamped — therefore
 * stale — service.
 *
 * @returns {{gitDir: string, commonDir: string}|null}
 */
function resolveGitDirs(root) {
  const dotGit = path.join(root, '.git');

  let stat;
  try { stat = fs.statSync(dotGit); } catch { return null; }
  if (stat.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };

  let pointer;
  try { pointer = fs.readFileSync(dotGit, 'utf8').trim(); } catch { return null; }
  const m = /^gitdir:\s*(.+)$/.exec(pointer);
  if (!m) return null;
  // the pointer may be absolute or relative to the worktree root
  const gitDir = path.resolve(root, m[1].trim());

  let commonDir = gitDir;
  try {
    const rel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
    if (rel) commonDir = path.resolve(gitDir, rel);
  } catch { /* no commondir — gitDir is its own common dir */ }

  return { gitDir, commonDir };
}

/**
 * Resolve HEAD to a commit sha, following a symbolic ref into refs/ or
 * packed-refs. HEAD is read from `gitDir` (per-worktree); refs are read from
 * `commonDir`, which is the same directory outside a linked worktree.
 */
function resolveHead(gitDir, commonDir = gitDir) {
  let head;
  try { head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim(); }
  catch { return null; }

  if (SHA_RE.test(head)) return head;              // detached HEAD

  const m = /^ref:\s*(.+)$/.exec(head);
  if (!m) return null;
  const ref = m[1].trim();

  try {
    const direct = fs.readFileSync(path.join(commonDir, ref), 'utf8').trim();
    if (SHA_RE.test(direct)) return direct;
  } catch { /* fall through to packed-refs */ }

  try {
    for (const line of fs.readFileSync(path.join(commonDir, 'packed-refs'), 'utf8').split('\n')) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref && SHA_RE.test(sha)) return sha;
    }
  } catch { /* no packed-refs */ }

  return null;
}

/**
 * A copy deployment (git archive, rsync, container image) has no .git, so the
 * commit must be stamped into the tree at deploy time. Only a well-formed sha
 * is trusted: a malformed file is worse than no answer, because check-stale.sh
 * would treat it as a real stamp.
 */
function readDeployedCommitFile(root) {
  try {
    const raw = fs.readFileSync(path.join(root, 'DEPLOYED_COMMIT'), 'utf8').trim();
    return SHA_RE.test(raw) ? raw : null;
  } catch { return null; }
}

/**
 * @param {string} [root] repository root (defaults to this package's root)
 * @returns {{commit: string|null, commitShort: string|null, startedAt: string, pid: number}}
 */
function readBuildInfo(root = path.join(__dirname, '..', '..')) {
  const dirs = resolveGitDirs(root);
  // git is authoritative for a real checkout; the file is the copy-deploy fallback
  const commit = (dirs ? resolveHead(dirs.gitDir, dirs.commonDir) : null)
    || readDeployedCommitFile(root);
  return {
    commit,
    commitShort: commit ? commit.slice(0, 7) : null,
    startedAt: new Date().toISOString(),
    pid: process.pid,
  };
}

// captured once, at module load — deliberately not re-read later
const BUILD_INFO = readBuildInfo();

/**
 * The Prometheus stanza deploy/check-stale.sh parses out of every service.
 *
 * Rendered here rather than per-service: check-stale.sh greps `^pool_build_info{`
 * and seds `commit="..."` from whatever each service emits, so it is the single
 * consumer of a format that used to be hand-written in each of them. An
 * unresolved commit renders as "unknown" rather than an empty label, since ""
 * seds out to nothing and reports a blank sha as the running version.
 *
 * @param {{commit: string|null, startedAt: string}} [info]
 * @returns {string[]} lines, to splice into a metrics body
 */
function buildInfoMetricLines(info = BUILD_INFO) {
  return [
    '# HELP pool_build_info commit this process was started from (1 = always)',
    '# TYPE pool_build_info gauge',
    `pool_build_info{commit="${info.commit || 'unknown'}",started_at="${info.startedAt}"} 1`,
  ];
}

module.exports = {
  BUILD_INFO, readBuildInfo, resolveHead, resolveGitDirs, readDeployedCommitFile,
  buildInfoMetricLines,
};
