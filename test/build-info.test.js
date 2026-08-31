'use strict';
/**
 * build-info.test.js — the commit stamp that makes a stale process visible.
 * See src/common/build-info.js for the incident this exists for.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readBuildInfo, resolveHead, BUILD_INFO, buildInfoMetricLines } = require('../src/common/build-info.js');

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

function tmpRepo(build) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildinfo-'));
  fs.mkdirSync(path.join(root, '.git', 'refs', 'heads'), { recursive: true });
  build(path.join(root, '.git'));
  return root;
}

test('resolves a branch HEAD through refs/heads', () => {
  const root = tmpRepo(g => {
    fs.writeFileSync(path.join(g, 'HEAD'), 'ref: refs/heads/master\n');
    fs.writeFileSync(path.join(g, 'refs', 'heads', 'master'), SHA + '\n');
  });
  assert.strictEqual(readBuildInfo(root).commit, SHA);
  assert.strictEqual(readBuildInfo(root).commitShort, 'aaaaaaa');
});

test('resolves a detached HEAD', () => {
  const root = tmpRepo(g => fs.writeFileSync(path.join(g, 'HEAD'), SHA + '\n'));
  assert.strictEqual(readBuildInfo(root).commit, SHA);
});

test('falls back to packed-refs when the loose ref is absent', () => {
  const root = tmpRepo(g => {
    fs.writeFileSync(path.join(g, 'HEAD'), 'ref: refs/heads/master\n');
    fs.writeFileSync(path.join(g, 'packed-refs'),
      `# pack-refs with: peeled fully-peeled sorted\n${OTHER} refs/heads/other\n${SHA} refs/heads/master\n`);
  });
  assert.strictEqual(readBuildInfo(root).commit, SHA);
});

test('a non-git deployment reports null rather than throwing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nogit-'));
  const info = readBuildInfo(root);
  assert.strictEqual(info.commit, null);
  assert.ok(info.startedAt, 'still reports when it started');
});

test('the stamp is captured at load, not re-read on access', () => {
  // this is the property that makes it useful: a `git pull` after startup must
  // NOT make a stale process start reporting the new commit
  const first = BUILD_INFO.commit;
  const second = require('../src/common/build-info.js').BUILD_INFO.commit;
  assert.strictEqual(first, second);
  assert.strictEqual(BUILD_INFO.pid, process.pid);
});

// In a linked git worktree, `.git` is a FILE containing `gitdir: <path>`, HEAD
// lives in that per-worktree gitdir, and refs live in the COMMON dir it points
// at via `commondir`. Without this, a service deployed from a worktree stamps
// commit=unknown and check-stale.sh reports "NO STAMP" forever — a false
// staleness alarm on the mechanism built to detect staleness.
function tmpWorktree({ relativeGitdir = false } = {}) {
  const main = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-main-'));
  fs.mkdirSync(path.join(main, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(main, '.git', 'refs', 'heads', 'feature'), SHA + '\n');

  const wtGitDir = path.join(main, '.git', 'worktrees', 'wt1');
  fs.mkdirSync(wtGitDir, { recursive: true });
  fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/feature\n');
  fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n');

  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-link-'));
  const target = relativeGitdir ? path.relative(wt, wtGitDir) : wtGitDir;
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${target}\n`);
  return { wt, wtGitDir, main };
}

test('resolves HEAD inside a linked worktree (.git file + commondir)', () => {
  const { wt } = tmpWorktree();
  assert.strictEqual(readBuildInfo(wt).commit, SHA);
});

test('handles a relative gitdir pointer in the .git file', () => {
  const { wt } = tmpWorktree({ relativeGitdir: true });
  assert.strictEqual(readBuildInfo(wt).commit, SHA);
});

test('a worktree falls back to packed-refs in the common dir', () => {
  const { wt, main } = tmpWorktree();
  fs.rmSync(path.join(main, '.git', 'refs', 'heads', 'feature'));
  fs.writeFileSync(path.join(main, '.git', 'packed-refs'),
    `# pack-refs with: peeled fully-peeled sorted\n${SHA} refs/heads/feature\n`);
  assert.strictEqual(readBuildInfo(wt).commit, SHA);
});

test('this repo stamps a real commit', () => {
  assert.match(readBuildInfo().commit, /^[0-9a-f]{40}$/);
});

// ── copy deployments ────────────────────────────────────────────────────────
// A tree exported with `git archive` has no .git, so the commit stamp came back
// null and check-stale.sh read the service as un-stamped — the exact blind spot
// this module exists to close. A DEPLOYED_COMMIT file written at deploy time
// restores the stamp without shipping the whole git directory.

test('falls back to DEPLOYED_COMMIT when there is no .git', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildinfo-copy-'));
  fs.writeFileSync(path.join(root, 'DEPLOYED_COMMIT'), SHA + '\n');

  assert.strictEqual(readBuildInfo(root).commit, SHA);
  assert.strictEqual(readBuildInfo(root).commitShort, 'aaaaaaa');
});

test('a real .git wins over a stale DEPLOYED_COMMIT file', () => {
  const root = tmpRepo(g => {
    fs.writeFileSync(path.join(g, 'HEAD'), 'ref: refs/heads/master\n');
    fs.writeFileSync(path.join(g, 'refs', 'heads', 'master'), SHA + '\n');
  });
  fs.writeFileSync(path.join(root, 'DEPLOYED_COMMIT'), OTHER + '\n');

  assert.strictEqual(readBuildInfo(root).commit, SHA,
    'git is authoritative for a checkout; the file is only a copy-deploy fallback');
});

test('a malformed DEPLOYED_COMMIT is not trusted', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildinfo-bad-'));
  fs.writeFileSync(path.join(root, 'DEPLOYED_COMMIT'), 'not-a-sha\n');

  assert.strictEqual(readBuildInfo(root).commit, null);
});

// ── the metric line ─────────────────────────────────────────────────────────
// deploy/check-stale.sh greps `^pool_build_info{` and seds commit="..." out of
// it. Every service that renders that stanza by hand is a chance for the format
// to drift out from under the one consumer that has to parse all of them.

test('buildInfoMetricLines renders the stanza check-stale.sh parses', () => {
  const lines = buildInfoMetricLines({ commit: SHA, startedAt: '2026-08-31T02:10:24.817Z' });

  assert.deepStrictEqual(lines, [
    '# HELP pool_build_info commit this process was started from (1 = always)',
    '# TYPE pool_build_info gauge',
    `pool_build_info{commit="${SHA}",started_at="2026-08-31T02:10:24.817Z"} 1`,
  ]);
});

test('an unresolved commit renders as "unknown", never as an empty label', () => {
  const lines = buildInfoMetricLines({ commit: null, startedAt: '2026-08-31T02:10:24.817Z' });

  assert.match(lines[2], /commit="unknown"/,
    'an empty label would sed out as "" and print a blank sha in the stale report');
});
