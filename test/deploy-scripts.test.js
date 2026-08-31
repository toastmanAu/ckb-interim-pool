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
const { spawnSync, spawn, execFileSync } = require('node:child_process');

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

// ── check-stale.sh ──────────────────────────────────────────────────────────

const CHECK_SH = path.join(REPO, 'deploy', 'check-stale.sh');

/**
 * A metrics endpoint. `readyAfterMs` keeps the socket bound but answers with an
 * empty body until it elapses — which is what check-stale.sh actually observes
 * during a restart, since `curl` on a refused connection also yields an empty
 * body. Binding up front keeps the port deterministic instead of racing to
 * reclaim one.
 */
async function metricsServer(t, { commit, readyAfterMs = 0 } = {}) {
  const startedAt = new Date().toISOString();
  const openedAt = Date.now();
  const server = http.createServer((req, res) => {
    if (Date.now() - openedAt < readyAfterMs) { res.writeHead(503); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end([
      '# HELP pool_build_info commit this process was started from (1 = always)',
      '# TYPE pool_build_info gauge',
      `pool_build_info{commit="${commit}",started_at="${startedAt}"} 1`,
    ].join('\n') + '\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { try { server.close(); } catch {} });
  return `http://127.0.0.1:${server.address().port}/metrics`;
}

/**
 * Must be async: spawnSync blocks the event loop, so the metrics server above
 * could never accept the script's connection and every check would time out.
 */
function runCheck(urls, env = {}) {
  return new Promise(resolve => {
    const child = spawn('bash', [CHECK_SH], {
      env: { ...process.env, POOL_METRICS_URLS: urls.join(','), POOL_CHECK_READY_SECS: '3', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', status => {
      assert.notStrictEqual(status, 127, `${CHECK_SH} is not executable by bash`);
      resolve({ status, stdout, stderr });
    });
  });
}

test('check-stale: reports a service on the tree commit as current', async t => {
  const url = await metricsServer(t, { commit: HEAD });

  const r = await runCheck([url]);

  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /all 1 service\(s\) current/);
});

test('check-stale: reports a service on a different commit as stale', async t => {
  const url = await metricsServer(t, { commit: 'd'.repeat(40) });

  const r = await runCheck([url]);

  assert.strictEqual(r.status, 1);
  assert.match(r.stdout, /STALE/);
  assert.match(r.stderr, /silently discards won blocks/,
    'genuine staleness is the incident condition and must stay loud');
});

// The 2026-08-31 false alarm: `systemctl restart && deploy/check-stale.sh` runs
// the check in the same second systemd returns, before node has bound its port.
// The documented workflow reported both services UNREACHABLE while the deploy
// had in fact succeeded.
test('check-stale: waits for a service that is still binding its port', async t => {
  const url = await metricsServer(t, { commit: HEAD, readyAfterMs: 1500 });

  const r = await runCheck([url]);

  assert.strictEqual(r.status, 0, `must not fail a service that is merely slow to start:\n${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /all 1 service\(s\) current/);
});

test('check-stale: an unreachable service is not reported as stale', async t => {
  // a port that was bound and released — nothing is listening now
  const dead = http.createServer();
  await new Promise(r => dead.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${dead.address().port}/metrics`;
  await new Promise(r => dead.close(r));

  const r = await runCheck([url]);

  assert.notStrictEqual(r.status, 0, 'unverified is not success');
  assert.notStrictEqual(r.status, 1, 'must not share the exit code that means stale');
  assert.match(r.stdout, /UNREACHABLE/);
  assert.doesNotMatch(r.stderr, /silently discards won blocks/,
    '"I could not reach it" is a different finding from "it is running old code", ' +
    'and crying the incident wording on a restart race trains the operator to ignore it');
});

// Exposing pool_build_info on the edge achieves nothing if the edge is still
// missing from the list of things checked — the omission, not the metric, is
// what left a failed edge deploy undetectable.
test('check-stale: the default URL list covers every service that serves build info', () => {
  const script = fs.readFileSync(CHECK_SH, 'utf8');
  const defaults = /POOL_METRICS_URLS:-([^}]*)/.exec(script);

  assert.ok(defaults, 'default URL list not found');
  for (const [service, port] of [['edge', '8082'], ['ingest', '9101'], ['wallet', '9102']]) {
    assert.match(defaults[1], new RegExp(`:${port}/metrics`), `${service} (:${port}) is not checked by default`);
  }
});
