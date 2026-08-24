import test from 'node:test';
import assert from 'node:assert';
import {
  isAllowedPath, ttlFor, cacheKeyFor, canonicalQueryFor, bucketFor, rateVerdict,
  corsHeadersFor, LIMITS, KNOWN_PARAMS, ALLOWED_ORIGINS,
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
  // /api/v1/blocks is the one endpoint with two known params (limit, cursor);
  // /shares only ever reads `window` at the origin (src/api/api-server.js),
  // so a fixture pairing it with `limit` was itself asserting a param the
  // origin never looks at — corrected as part of the round-2 fix.
  const cursor = '2026-08-24T00:00:00.000Z';
  const a = cacheKeyFor(`https://api.wyltekpool.com/api/v1/blocks?cursor=${cursor}&limit=10`);
  const b = cacheKeyFor(`https://api.wyltekpool.com/api/v1/blocks?limit=10&cursor=${cursor}`);
  assert.strictEqual(a, b, 'param order must not matter');
  assert.ok(a.includes('limit=10') && a.includes('cursor='));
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

// --- Fix-round regression tests (security review, 2026-08-24) ---

test('C1: cacheKeyFor canonicalises limit values so the origin\'s clamp/parse behaviour is respected', () => {
  const base = 'https://api.wyltekpool.com/api/v1/blocks';
  assert.strictEqual(
    cacheKeyFor(`${base}?limit=101`), cacheKeyFor(`${base}?limit=999999`),
    'values that the origin clamps to the same result must share a cache key');
  assert.strictEqual(
    cacheKeyFor(`${base}?limit=20abc`), cacheKeyFor(`${base}?limit=20`),
    'parseInt-equivalent values must share a cache key, matching origin parseInt semantics');
  // Duplicate-value semantics are covered by the dedicated NEW-C1 test below —
  // round 1 asserted "first value wins" here, which was WRONG (the origin's
  // `Object.fromEntries(url.searchParams)` takes the LAST value); see NEW-C1.
});

// The original C2 test (forged cursor vs. honest limit) is NOT load-bearing:
// mutation-testing showed reverting cacheKeyFor's URLSearchParams assembly
// back to hand-interpolation left it passing, because C1's cursor-validity
// check alone (Date.parse rejects "&limit=1") already made the two URLs
// differ. Replaced with a test that isolates the URLSearchParams-vs-string-
// interpolation property directly: a value that SURVIVES canonicalisation
// (a valid cursor) and contains a delimiter character must appear
// percent-encoded in the key, never raw. See the mutation round-trip in the
// task report for proof this version is load-bearing.
test('C2 (replacement): a surviving cursor value containing "=" is percent-encoded in the cache key, never raw', () => {
  // Date.parse tolerates "=" as a loose separator (V8), so this is a valid,
  // in-spec cursor per canonicalizeValue's own Date.parse check — it is not
  // an edge case being special-cased for the test.
  const key = cacheKeyFor('https://api.wyltekpool.com/api/v1/blocks?cursor=2026%3D1');
  assert.ok(key.includes('cursor=2026%3D1'), `expected the delimiter percent-encoded, got: ${key}`);
  assert.ok(!key.includes('cursor=2026=1'), `a raw, unencoded delimiter must never appear in the key, got: ${key}`);
});

test('NEW-C1: duplicate limit values resolve via the LAST occurrence, matching the origin\'s Object.fromEntries semantics', () => {
  const base = 'https://api.wyltekpool.com/api/v1/blocks';
  const dup = cacheKeyFor(`${base}?limit=100&limit=1`);
  const last = cacheKeyFor(`${base}?limit=1`);
  const first = cacheKeyFor(`${base}?limit=100`);
  assert.strictEqual(dup, last,
    'a duplicated param must resolve to its LAST value — src/api/api-server.js:312 does `Object.fromEntries(url.searchParams)`, which keeps the last');
  assert.notStrictEqual(dup, first, 'must not resolve to the first value (round-1\'s bug)');
});

test('per-route params: /api/v1/pool has no known params, so cursor is ignored entirely (not just "unrecognised value")', () => {
  const bare = cacheKeyFor('https://api.wyltekpool.com/api/v1/pool');
  const withCursor = cacheKeyFor('https://api.wyltekpool.com/api/v1/pool?cursor=2026-08-24T00:00:00.000Z');
  assert.strictEqual(withCursor, bare,
    '/api/v1/pool never reads a cursor at the origin, so any cursor value — valid or not — must not vary its key');
});

test('per-route limit bounds: /api/v1/miners/top clamps at 50 (its real origin max), not the flat max used by other routes', () => {
  const a = cacheKeyFor('https://api.wyltekpool.com/api/v1/miners/top?limit=51');
  const b = cacheKeyFor('https://api.wyltekpool.com/api/v1/miners/top?limit=100');
  assert.strictEqual(a, b, 'both must clamp to 50 (src/api/api-server.js:142), not share a flat max=100 with /blocks or /payouts');
});

test('NEW-C2: an uncanonicalisable known param is dropped from the FORWARDED QUERY too, not just the cache key', () => {
  // Postgres accepts 'epoch'/'yesterday'/'now'/'infinity' as timestamptz
  // literals even though Date.parse rejects them as invalid — so forwarding
  // the RAW query while caching a canonical (param-dropped) key lets one
  // request store a genuinely different origin response under the key that
  // a bare request should hold. The fix is architectural: canonicalQueryFor
  // is the SAME canonicalisation cacheKeyFor is built from, and Task 8 must
  // forward canonicalQueryFor's output instead of the raw query — so a
  // dropped param is absent from the request the origin actually serves,
  // not just from the key describing it.
  const base = 'https://api.wyltekpool.com/api/v1/blocks';
  const bareQuery = canonicalQueryFor(base);
  const bareKey = cacheKeyFor(base);
  for (const bad of ['epoch', 'yesterday', 'now', 'infinity']) {
    const url = `${base}?cursor=${bad}`;
    assert.strictEqual(canonicalQueryFor(url), bareQuery,
      `cursor=${bad} must be dropped from the origin-bound query exactly like a bare request`);
    assert.strictEqual(cacheKeyFor(url), bareKey,
      'the cache key is derived from the same canonical query that gets forwarded, so they can never diverge');
  }
});

test('C3: isAllowedPath rejects malformed miner paths with doubled or trailing slashes', () => {
  const ADDR = 'ckb1qyqt8xaupvm8837nv3gtc9x0ekkj64vud3jqfwyw5v';
  for (const p of [
    `/api/v1/miners//${ADDR}`,
    `/api/v1/miners/${ADDR}//workers`,
    `/api/v1/miners/${ADDR}/`,
    '/api/v1/pool/',
  ]) {
    assert.strictEqual(isAllowedPath(p), false, `${p} must be denied`);
  }
});

test('I1: rateVerdict fails closed on malformed bucket state instead of disabling limits or locking out forever', () => {
  const limits = LIMITS.feed;
  for (const bad of [{}, { tokens: NaN }, { tokens: -Infinity }, 'str']) {
    const v = rateVerdict(bad, 1000, limits);
    assert.ok(Number.isFinite(v.state.tokens), `state.tokens must be finite for input ${JSON.stringify(bad)}`);
    assert.ok(Number.isFinite(v.retryAfter), `retryAfter must be finite for input ${JSON.stringify(bad)}`);
    assert.strictEqual(typeof v.allowed, 'boolean', `allowed must be a boolean for input ${JSON.stringify(bad)}`);
  }
});

test('I3: bucketFor is a total function — never throws on non-string input', () => {
  for (const bad of [null, undefined, 42, {}, []]) {
    assert.doesNotThrow(() => bucketFor(bad), `bucketFor must not throw on ${JSON.stringify(bad)}`);
  }
});

test('KNOWN_PARAMS is exactly the per-route set of cache-varying params the origin accepts', () => {
  const paramsOf = (route) => Object.keys(KNOWN_PARAMS[route]).sort();
  assert.deepStrictEqual(paramsOf('/api/v1/pool'), []);
  assert.deepStrictEqual(paramsOf('/api/v1/network'), []);
  assert.deepStrictEqual(paramsOf('/api/v1/edges'), []);
  assert.deepStrictEqual(paramsOf('/api/v1/policy'), []);
  assert.deepStrictEqual(paramsOf('/api/v1/miners/top'), ['limit']);
  assert.deepStrictEqual(paramsOf('/api/v1/blocks'), ['cursor', 'limit']);
  assert.deepStrictEqual(paramsOf('/api/v1/payouts'), ['limit']);
  assert.deepStrictEqual(paramsOf('miner:address'), []);
  assert.deepStrictEqual(paramsOf('miner:workers'), []);
  assert.deepStrictEqual(paramsOf('miner:payouts'), []);
  assert.deepStrictEqual(paramsOf('miner:blocks'), []);
  assert.deepStrictEqual(paramsOf('miner:shares'), ['window']);
  assert.deepStrictEqual(paramsOf('miner:hashrate-window'), ['hours']);

  // The per-endpoint limit bounds that motivated this whole restructure.
  assert.strictEqual(KNOWN_PARAMS['/api/v1/miners/top'].limit.max, 50);
  assert.strictEqual(KNOWN_PARAMS['/api/v1/blocks'].limit.max, 100);
  assert.strictEqual(KNOWN_PARAMS['/api/v1/payouts'].limit.max, 100);
});

test('ALLOWED_ORIGINS is exactly the production site origins', () => {
  assert.deepStrictEqual(ALLOWED_ORIGINS, ['https://wyltekpool.com', 'https://www.wyltekpool.com']);
});
