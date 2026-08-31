'use strict';
/**
 * deploy-scripts.test.js — the deploy VERIFICATION path, exercised as scripts.
 *
 * This path is the least-tested part of the system and has now failed twice in
 * production: once with no commit stamp at all (fixed in a5be24d), once with a
 * stamp silently truncated to zero bytes by a `>` redirect whose command failed.
 * Both times the readers behaved correctly and the writing/checking step was an
 * untested shell line, so these run the real scripts as subprocesses.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync, execFileSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const STAMP_SH = path.join(REPO, 'deploy', 'stamp-commit.sh');

const HEAD = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

function tmpTree(prefix = 'stamp-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runStamp(args, opts = {}) {
  const r = spawnSync('bash', [STAMP_SH, ...args], { encoding: 'utf8', ...opts });
  // Without this, every negative test below passes when the script is simply
  // missing: bash exits non-zero and writes nothing, which satisfies "failed
  // loudly and touched nothing" for entirely the wrong reason.
  assert.notStrictEqual(r.status, 127, `${STAMP_SH} is not executable by bash`);
  assert.doesNotMatch(r.stderr || '', /No such file or directory/,
    `${STAMP_SH} does not exist`);
  return r;
}

// ── stamp-commit.sh ─────────────────────────────────────────────────────────

test('stamp-commit: writes the resolved sha into the target tree', () => {
  const tree = tmpTree();

  const r = runStamp([tree]);

  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(tree, 'DEPLOYED_COMMIT'), 'utf8'), HEAD + '\n');
});

// The exact 2026-08-31 failure: `git rev-parse` ran somewhere without a .git,
// printed nothing to stdout, and the redirect had already truncated the stamp.
test('stamp-commit: resolves the ref against the repo, not the caller cwd', () => {
  const tree = tmpTree();

  // cwd is a directory with no .git — a bare `git rev-parse` here exits 128
  const r = runStamp([tree], { cwd: tree });

  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(tree, 'DEPLOYED_COMMIT'), 'utf8'), HEAD + '\n');
});

test('stamp-commit: an unresolvable ref leaves an existing stamp untouched', () => {
  const tree = tmpTree();
  const stamp = path.join(tree, 'DEPLOYED_COMMIT');
  const previous = 'c'.repeat(40) + '\n';
  fs.writeFileSync(stamp, previous);

  const r = runStamp([tree, 'no-such-ref-anywhere']);

  assert.notStrictEqual(r.status, 0, 'must fail loudly');
  assert.match(r.stderr, /no-such-ref-anywhere/,
    'the script must name what it could not resolve');
  assert.strictEqual(fs.readFileSync(stamp, 'utf8'), previous,
    'a failed stamp must never destroy the previous good one — that is how an ' +
    'empty DEPLOYED_COMMIT reached production');
});

test('stamp-commit: leaves no temp file behind on failure', () => {
  const tree = tmpTree();

  runStamp([tree, 'no-such-ref-anywhere']);

  assert.deepStrictEqual(fs.readdirSync(tree), [],
    'a half-written .tmp would be the next thing to get mistaken for a stamp');
});

test('stamp-commit: refuses a target tree that does not exist', () => {
  const missing = path.join(os.tmpdir(), 'definitely-not-here-' + Date.now());

  const r = runStamp([missing]);

  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, new RegExp(missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    'the script must name the tree it refused');
});
