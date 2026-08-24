import test from 'node:test';
import assert from 'node:assert';
import {
  isAllowedPath, ttlFor, cacheKeyFor, bucketFor, rateVerdict, corsHeadersFor, LIMITS,
} from '../worker/lib/decide.js';

const ADDR = 'ckb1qyqt8xaupvm8837nv3gtc9x0ekkj64vud3jqfwyw5v';

test('isAllowedPath: permits exactly the public read endpoints', () => {
  for (const p of ['/api/v1/pool', '/api/v1/network', '/api/v1/edges', '/api/v1/blocks',
                   '/api/v1/payouts', '/api/v1/policy', '/api/v1/miners/top',
                   `/api/v1/miners/${ADDR}`, `/api/v1/miners/${ADDR}/workers`,
                   `/api/v1/miners/${ADDR}/shares`, `/api/v1/miners/${ADDR}/payouts`,
                   `/api/v1/miners/${ADDR}/blocks`, `/api/v1/miners/${ADDR}/hashrate-window`]) {
    assert.ok(isAllowedPath(p), `${p} should be allowed`);
  }
});

test('isAllowedPath: denies everything else, including admin and traversal', () => {
  for (const p of ['/', '/admin', '/api/v1/admin/payouts/pause', '/api/v1/../admin',
                   '/health', '/api/v2/pool', '/api/v1/pool/../../admin',
                   `/api/v1/miners/${ADDR}/secret`]) {
    assert.strictEqual(isAllowedPath(p), false, `${p} must be denied`);
  }
});

test('ttlFor: 60s for feeds, 15s for miner lookups, 0 for denied', () => {
  assert.strictEqual(ttlFor('/api/v1/pool'), 60);
  assert.strictEqual(ttlFor('/api/v1/payouts'), 60);
  assert.strictEqual(ttlFor('/api/v1/miners/top'), 60);
  assert.strictEqual(ttlFor(`/api/v1/miners/${ADDR}`), 15);
  assert.strictEqual(ttlFor('/admin'), 0);
});

test('cacheKeyFor: drops unknown params so random query strings cannot bust the cache', () => {
  const a = cacheKeyFor('https://api.wyltekpool.com/api/v1/blocks?limit=20');
  const b = cacheKeyFor('https://api.wyltekpool.com/api/v1/blocks?limit=20&cachebust=91726');
  assert.strictEqual(a, b, 'unknown params must not produce a distinct cache key');
});

test('cacheKeyFor: preserves known params and sorts them', () => {
  const a = cacheKeyFor('https://api.wyltekpool.com/api/v1/miners/x/shares?window=24h&limit=10');
  const b = cacheKeyFor('https://api.wyltekpool.com/api/v1/miners/x/shares?limit=10&window=24h');
  assert.strictEqual(a, b, 'param order must not matter');
  assert.ok(a.includes('window=24h') && a.includes('limit=10'));
});

test('cacheKeyFor: distinct resources keep distinct keys', () => {
  assert.notStrictEqual(
    cacheKeyFor('https://api.wyltekpool.com/api/v1/blocks?limit=20'),
    cacheKeyFor('https://api.wyltekpool.com/api/v1/blocks?limit=50'));
});

test('bucketFor: miner lookups are rate limited separately', () => {
  assert.strictEqual(bucketFor(`/api/v1/miners/${ADDR}`), 'miner');
  assert.strictEqual(bucketFor('/api/v1/miners/top'), 'feed');
  assert.strictEqual(bucketFor('/api/v1/pool'), 'feed');
});

test('rateVerdict: allows under budget and refills over time', () => {
  const limits = LIMITS.feed;
  let v = rateVerdict(null, 1000, limits);
  assert.strictEqual(v.allowed, true);
  assert.strictEqual(v.state.tokens, limits.burst - 1);

  // Drain the bucket.
  let state = v.state;
  for (let i = 0; i < limits.burst - 1; i++) {
    state = rateVerdict(state, 1000, limits).state;
  }
  const denied = rateVerdict(state, 1000, limits);
  assert.strictEqual(denied.allowed, false, 'bucket exhausted');
  assert.ok(denied.retryAfter >= 1, 'a positive Retry-After is returned');

  // After enough time to refill, it allows again.
  const later = rateVerdict(denied.state, 1000 + (limits.refillSeconds * 1000), limits);
  assert.strictEqual(later.allowed, true, 'bucket refills with elapsed time');
});

test('rateVerdict: never accumulates more than the burst allowance', () => {
  const limits = LIMITS.feed;
  const v = rateVerdict({ tokens: limits.burst, updatedAt: 0 }, 999999999, limits);
  assert.ok(v.state.tokens <= limits.burst, 'tokens are capped at burst');
});

test('corsHeadersFor: echoes only allowed origins', () => {
  const ok = corsHeadersFor('https://wyltekpool.com', ['https://wyltekpool.com']);
  assert.strictEqual(ok['Access-Control-Allow-Origin'], 'https://wyltekpool.com');
  assert.strictEqual(ok['Vary'], 'Origin');

  const bad = corsHeadersFor('https://evil.example', ['https://wyltekpool.com']);
  assert.ok(!('Access-Control-Allow-Origin' in bad), 'disallowed origin gets no CORS grant');

  const none = corsHeadersFor(null, ['https://wyltekpool.com']);
  assert.ok(!('Access-Control-Allow-Origin' in none));
});

test('corsHeadersFor: never emits a wildcard', () => {
  for (const o of ['https://wyltekpool.com', 'https://evil.example', null, '*']) {
    const h = corsHeadersFor(o, ['https://wyltekpool.com']);
    assert.notStrictEqual(h['Access-Control-Allow-Origin'], '*');
  }
});
