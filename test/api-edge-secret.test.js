'use strict';
/**
 * api-edge-secret.test.js — C-1: origin-api.wyltekpool.com is a second,
 * publicly resolvable hostname in front of src/api/api-server.js (see
 * deploy/proxy/cloudflared.yml and docs/interim-pool/RUNBOOK.md §8b).
 * Cloudflare's proxy there is a CDN, not an access control, so this server
 * must reject any request that doesn't carry the shared X-Pool-Edge secret
 * the Worker (worker/index.js) sends — UNLESS no secret has been
 * configured, in which case the check must be a complete no-op (local dev,
 * the rest of this test suite, and Tailscale-only operator access all rely
 * on that).
 *
 * No database needed: every case here is decided by the gate in handle()
 * before any route touches `db`, using '/health' (or '/', the operator
 * dashboard) as the target.
 */
const test = require('node:test');
const assert = require('node:assert');
const { createApiServer } = require('../src/api/api-server.js');

async function startServer(edgeSecret) {
  const api = createApiServer({ db: {}, policy: {}, logger: { log: () => {} }, edgeSecret });
  const server = api.server.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base };
}

test('edge secret: unset — every request proceeds regardless of header (backwards compatible)', async t => {
  const { server, base } = await startServer('');
  t.after(() => server.close());

  const noHeader = await fetch(`${base}/health`);
  assert.strictEqual(noHeader.status, 200, 'no header, no secret configured -> proceeds');

  const withHeader = await fetch(`${base}/health`, { headers: { 'X-Pool-Edge': 'anything-at-all' } });
  assert.strictEqual(withHeader.status, 200, 'a header is simply ignored when unconfigured');

  const dashboard = await fetch(`${base}/`);
  assert.strictEqual(dashboard.status, 200, 'dashboard also unaffected when unconfigured');
});

test('edge secret: configured and matching — request proceeds', async t => {
  const { server, base } = await startServer('correct-horse-battery-staple');
  t.after(() => server.close());

  const res = await fetch(`${base}/health`, {
    headers: { 'X-Pool-Edge': 'correct-horse-battery-staple' },
  });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(await res.json(), { ok: true });
});

test('edge secret: configured and wrong — 403, no detail', async t => {
  const { server, base } = await startServer('correct-horse-battery-staple');
  t.after(() => server.close());

  const res = await fetch(`${base}/health`, { headers: { 'X-Pool-Edge': 'wrong-guess' } });
  assert.strictEqual(res.status, 403);
  const body = await res.json();
  assert.deepStrictEqual(body, { error: 'forbidden' });
});

test('edge secret: configured, header absent — 403 (this is the actual bypass being closed)', async t => {
  const { server, base } = await startServer('correct-horse-battery-staple');
  t.after(() => server.close());

  const res = await fetch(`${base}/api/v1/pool`);
  assert.strictEqual(res.status, 403);

  // The operator dashboard specifically must not be reachable uncredentialed
  // — this is the concrete harm C-1 describes (full, untruncated miner data
  // served to anyone who resolves the origin hostname).
  const dashboard = await fetch(`${base}/`);
  assert.strictEqual(dashboard.status, 403);
  const dashboardBody = await dashboard.text();
  assert.ok(!dashboardBody.includes('<title>'), 'dashboard HTML must not be served without the secret');
});

test('edge secret: configured, empty header value — treated as absent (403)', async t => {
  const { server, base } = await startServer('correct-horse-battery-staple');
  t.after(() => server.close());

  const res = await fetch(`${base}/health`, { headers: { 'X-Pool-Edge': '' } });
  assert.strictEqual(res.status, 403);
});
