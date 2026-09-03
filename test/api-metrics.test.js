'use strict';
/**
 * api-metrics.test.js — pool-api's operational metrics port.
 *
 * pool-api was the last service check-stale.sh could not see: it serves only
 * /health and /ready, no pool_build_info, so a silently failed api deploy left
 * nothing to detect it. The edge had the same gap until 93430da.
 *
 * These metrics deliberately do NOT live on the public API port. That server
 * gates every request on X-Pool-Edge once POOL_EDGE_SECRET is set, which would
 * make check-stale.sh start returning 403 at exactly the moment the site goes
 * public — and the gate cannot be relaxed for loopback, because cloudflared
 * reaches the origin over loopback too (see the note in src/api/main.js).
 * A separate loopback-only port is how ingest and the wallet already do this,
 * and the tunnel forwards only :8083.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createMetricsServer, metricsBody, METRICS_BIND } = require('../src/api/metrics-server.js');

function listen(server) {
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

test('renders pool_build_info in the shape check-stale.sh parses', () => {
  assert.match(
    metricsBody(), /^pool_build_info\{commit="[^"]+",started_at="[^"]+"\} 1$/m,
    'must match the line check-stale.sh greps and seds',
  );
});

test('serves the metrics body on /metrics', async t => {
  const server = createMetricsServer();
  t.after(() => { try { server.close(); } catch {} });
  const port = await listen(server);

  const res = await fetch(`http://127.0.0.1:${port}/metrics`);

  assert.strictEqual(res.status, 200);
  assert.match(await res.text(), /^pool_build_info\{/m);
});

test('serves nothing else', async t => {
  const server = createMetricsServer();
  t.after(() => { try { server.close(); } catch {} });
  const port = await listen(server);

  for (const p of ['/', '/health', '/api/v1/pool']) {
    const res = await fetch(`http://127.0.0.1:${port}${p}`);
    assert.strictEqual(res.status, 404, `${p} must not be served here`);
  }
});

// The bind is not configurable on purpose: this port carries no auth, and the
// public surface is the separately-bound :8083.
test('is pinned to loopback with no environment override', () => {
  assert.strictEqual(METRICS_BIND, '127.0.0.1');

  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'api', 'metrics-server.js'), 'utf8');
  assert.doesNotMatch(src, /POOL_API_METRICS_BIND|process\.env\.\w*BIND/,
    'no env var may widen this bind — an unauthenticated port must stay on loopback');
});

// Exposing the metric achieves nothing if the checker is not told to look at
// it. That omission is exactly what left the edge unchecked after 93430da.
test('check-stale.sh checks the api metrics port by default', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'check-stale.sh'), 'utf8');
  const defaults = /POOL_METRICS_URLS:-([^}]*)/.exec(script);

  assert.ok(defaults, 'default URL list not found');
  for (const [service, port] of [['edge', '8082'], ['ingest', '9101'], ['wallet', '9102'], ['api', '9103']]) {
    assert.match(defaults[1], new RegExp(`:${port}/metrics`), `${service} (:${port}) is not checked by default`);
  }
});
