'use strict';
/**
 * edge-secret-script.test.js — deploy/set-edge-secret.sh.
 *
 * The X-Pool-Edge secret has to be byte-identical in two places (a Worker
 * secret and a root-only EnvironmentFile on the origin) or the Worker gets 403
 * from its own origin. Doing that by hand is how the 2026-08-31 DEPLOYED_COMMIT
 * truncation happened: an ad-hoc shell line in the deploy path, untested.
 *
 * These drive the real script in --dry-run, which is the only mode that does
 * not need root or a Cloudflare login.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const SCRIPT = path.join(REPO, 'deploy', 'set-edge-secret.sh');

function run(args = [], env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgesec-'));
  const secretFile = path.join(dir, 'edge-secret.conf');
  const dropinDir = path.join(dir, 'pool-api.service.d');
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    cwd: REPO,
    env: {
      ...process.env,
      POOL_EDGE_SECRET_FILE: secretFile,
      POOL_API_DROPIN_DIR: dropinDir,
      ...env,
    },
  });
  assert.notStrictEqual(r.status, 127, `${SCRIPT} is not executable by bash`);
  assert.doesNotMatch(r.stderr || '', /No such file or directory.*set-edge-secret/,
    `${SCRIPT} does not exist`);
  return { ...r, dir, secretFile, dropinDir };
}

test('dry run reports both halves it would write', () => {
  const r = run(['--dry-run']);

  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /edge-secret\.conf/, 'names the origin half');
  assert.match(r.stdout, /EDGE_SECRET/, 'names the Worker half');
});

test('dry run writes nothing at all', () => {
  const r = run(['--dry-run']);

  assert.strictEqual(fs.existsSync(r.secretFile), false, 'no secret file');
  assert.strictEqual(fs.existsSync(r.dropinDir), false, 'no drop-in directory');
});

// The value must never reach a terminal, a log, or shell history.
test('dry run output carries no long hex string', () => {
  const r = run(['--dry-run']);

  assert.doesNotMatch(r.stdout + r.stderr, /[0-9a-f]{32,}/,
    'a hex string that long could only be the secret');
});

// The check above is weak on its own: --dry-run exits before the secret is even
// generated, so it would pass against a script that leaks freely on the real
// path. These read the source instead, and cover the leak vectors that matter
// on the path the test cannot execute without root.
test('never passes the secret as a command-line argument', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');

  assert.doesNotMatch(src, /-H\s+["']?X-Pool-Edge:\s*\$(\{)?SECRET/,
    'an -H argument puts the secret in /proc/<pid>/cmdline, readable by any ' +
    'local user running ps for the life of the request — use a 0600 curl --config',
  );
});

test('never writes the secret into the systemd drop-in', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const dropin = /printf\s+'\[Service\][^']*'/.exec(src);

  assert.ok(dropin, 'drop-in is written with a literal printf template');
  assert.doesNotMatch(dropin[0], /POOL_EDGE_SECRET=%s|\$SECRET/,
    'the drop-in must carry an EnvironmentFile reference, not the value — ' +
    'unit drop-ins are world-readable, the referenced file is 0600',
  );
});

test('refuses to overwrite an existing secret without --rotate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edgesec-'));
  const secretFile = path.join(dir, 'edge-secret.conf');
  fs.writeFileSync(secretFile, 'POOL_EDGE_SECRET=alreadyset\n');

  const r = spawnSync('bash', [SCRIPT, '--dry-run'], {
    encoding: 'utf8', cwd: REPO,
    env: { ...process.env, POOL_EDGE_SECRET_FILE: secretFile, POOL_API_DROPIN_DIR: path.join(dir, 'd') },
  });

  assert.notStrictEqual(r.status, 0, 'must not silently rotate');
  assert.match(r.stderr, /--rotate/, 'must say how to proceed deliberately');
  assert.strictEqual(fs.readFileSync(secretFile, 'utf8'), 'POOL_EDGE_SECRET=alreadyset\n',
    'a half-rotated pair means the Worker 403s against its own origin');
});

test('refuses to run outside the repo (no worker/ to provision)', () => {
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'notrepo-'));
  const r = spawnSync('bash', [SCRIPT, '--dry-run'], {
    encoding: 'utf8', cwd: elsewhere,
    env: { ...process.env, POOL_EDGE_SECRET_FILE: path.join(elsewhere, 's'), POOL_API_DROPIN_DIR: path.join(elsewhere, 'd') },
  });

  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /worker/i, 'must say what it could not find');
});
