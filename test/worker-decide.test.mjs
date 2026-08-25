import test from 'node:test';
import assert from 'node:assert';

// Cloudflare Workers always run in UTC — there is no local timezone concept
// in a Workers isolate. Node's Date.parse has an implementation-defined
// legacy fallback for date-only strings that fall outside the strict ISO
// 8601 extended subset (e.g. a 5-digit year like "10000-01-01"), and that
// fallback CAN consult the process's ambient TZ. On a dev/CI machine with a
// non-UTC TZ this makes such inputs parse to a DIFFERENT (and still
// 24-character, still in-range) instant than they do in production — a
// false negative for the ISO-expanded-year regression tests below, and
// pure test-environment flakiness having nothing to do with decide.js
// itself. Forcing UTC here makes this file's behaviour match the actual
// runtime deterministically, on any machine.
process.env.TZ = 'UTC';

import {
  isAllowedPath, ttlFor, cacheKeyFor, canonicalQueryFor, decideRequest, bucketFor,
  rateVerdict, corsHeadersFor, LIMITS, KNOWN_PARAMS, ALLOWED_ORIGINS,
  EXACT_PATHS, MINER_SUBPATHS,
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
// differ. Replaced (round 2) with a test isolating the URLSearchParams-vs-
// string-interpolation property directly via a value that survives
// canonicalisation and contains a character requiring percent-encoding.
//
// Round-2-review correction (Item 4): the replacement originally used
// cursor=2026%3D1 ("2026=1" decoded) with a comment calling it "a valid,
// in-spec cursor" — that was wrong. "2026=1" is Date.parse-tolerant but is
// NOT a value Postgres accepts as ::timestamptz; it's exactly the class
// Item 3 closes. After Item 3, cursor is canonicalised to a plain ISO 8601
// instant, which never contains "=" (so "2026=1" no longer survives
// canonicalisation at all — it becomes a different, real ISO instant) but
// ALWAYS contains ":", which still requires percent-encoding and is what
// hand-interpolation would emit raw. This remains a real regression guard:
// if a future KNOWN_PARAMS kind's canonical value could ever carry "=" or
// "&" (the original C2 vector), only this URLSearchParams-based assembly —
// not the presence of any particular character — is what stops it forging
// extra key/value pairs into the cache key.
test('C2 (replacement): cacheKeyFor percent-encodes a cursor\'s canonical ISO value via URLSearchParams, never raw string interpolation', () => {
  const key = cacheKeyFor('https://api.wyltekpool.com/api/v1/blocks?cursor=2026-08-24T00:00:00.000Z');
  assert.ok(key.includes('cursor=2026-08-24T00%3A00%3A00.000Z'), `expected the colon percent-encoded, got: ${key}`);
  assert.ok(!key.includes('cursor=2026-08-24T00:00:00.000Z'), `a raw, unencoded colon must never appear in the key, got: ${key}`);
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

test('ITEM3: cursor canonicalises to a single ISO instant, collapsing every equivalent spelling onto one key', () => {
  const base = 'https://api.wyltekpool.com/api/v1/blocks';
  const iso = cacheKeyFor(`${base}?cursor=2026-08-24T00:00:00.000Z`);
  // '+' must be percent-encoded (%2B) in the fixture itself — a raw '+' in
  // a query string is decoded as a space by URLSearchParams (x-www-form-
  // urlencoded semantics), which is a test-fixture concern, not something
  // decide.js needs to handle (it only ever sees the already-decoded value).
  const withOffset = cacheKeyFor(`${base}?cursor=2026-08-24T00:00:00.000%2B00:00`);
  const human = cacheKeyFor(`${base}?cursor=Aug 24 2026 UTC`);
  assert.strictEqual(iso, withOffset,
    'a +00:00-offset spelling of the same instant must key identically to its Z spelling');
  assert.strictEqual(iso, human,
    'a human-readable spelling of the same instant must key identically too, not mint a third cache entry');
});

test('ITEM3: a Date.parse-tolerant but Postgres-hostile cursor spelling never reaches the key or forwarded query raw', () => {
  const base = 'https://api.wyltekpool.com/api/v1/blocks';
  // Date.parse tolerates "=" as a loose separator, but '2026=1'::timestamptz
  // is not valid Postgres syntax — forwarding it raw previously reached the
  // database as-is and raised "invalid input syntax" (a 500). After Item 3
  // it is canonicalised to a real ISO instant instead of forwarded verbatim.
  const q = canonicalQueryFor(`${base}?cursor=2026=1`);
  assert.ok(!q.includes('2026=1'),
    `the raw, Postgres-hostile spelling must never survive into the forwarded query, got: ${q}`);
  assert.match(q, /^cursor=\d{4}-\d{2}-\d{2}T/, `expected a canonical ISO instant, got: ${q}`);
});

test('FINDING 1/5: cursor drops a year > 9999 rather than forwarding the ISO expanded-year form', () => {
  // Round-2 regression: these WORKED in round 2 (forwarded raw — Postgres's
  // timestamptz range runs to 294276 AD) but round 3's ISO canonicalisation
  // rewrote them into toISOString()'s expanded-year form (a leading +/- and
  // a six-digit year), which Postgres's timestamptz parser rejects outright.
  const base = 'https://api.wyltekpool.com/api/v1/blocks';
  const bareQuery = canonicalQueryFor(base);
  assert.strictEqual(canonicalQueryFor(`${base}?cursor=10000-01-01`), bareQuery,
    'a year > 9999 must be dropped, not forwarded in the expanded-year form');
  assert.strictEqual(canonicalQueryFor(`${base}?cursor=275760-09-13`), bareQuery,
    'a year > 9999 must be dropped, not forwarded in the expanded-year form');
});

test('FINDING 2/5: cursor drops year 0000', () => {
  // Residual, not new: round 2 also forwarded this raw and Postgres
  // rejected it too — the same invalid-input-syntax 500 class Item 3 was
  // chartered to close. toISOString() happily emits "0000-...", a 24-char
  // string that a bare length check alone would NOT catch.
  const base = 'https://api.wyltekpool.com/api/v1/blocks';
  const bareQuery = canonicalQueryFor(base);
  assert.strictEqual(canonicalQueryFor(`${base}?cursor=0000-01-01`), bareQuery,
    'year 0000 must be dropped — toISOString() emits it but Postgres rejects it');
});

test('FINDING 3/5: cursor drops a negative year', () => {
  const base = 'https://api.wyltekpool.com/api/v1/blocks';
  const bareQuery = canonicalQueryFor(base);
  assert.strictEqual(canonicalQueryFor(`${base}?cursor=-000001-01-01`), bareQuery,
    'a negative year must be dropped, not forwarded in the expanded-year form');
});

test('FINDING 4/5: cursor drops the Date range boundary instants rather than forwarding them in expanded-year form', () => {
  // The +/-8.64e15ms Date range boundaries — the most extreme instants
  // Date.parse will ever accept — must also be dropped. '+' must be
  // percent-encoded (%2B) in the fixture: a raw '+' in a query string is
  // decoded as a space by URLSearchParams (x-www-form-urlencoded rules).
  const base = 'https://api.wyltekpool.com/api/v1/blocks';
  const bareQuery = canonicalQueryFor(base);
  assert.strictEqual(canonicalQueryFor(`${base}?cursor=%2B275760-09-13T00:00:00.000Z`), bareQuery,
    'the maximum Date instant must be dropped, not forwarded in the expanded-year form');
  assert.strictEqual(canonicalQueryFor(`${base}?cursor=-271821-04-20T00:00:00.000Z`), bareQuery,
    'the minimum Date instant must be dropped, not forwarded in the expanded-year form');
});

test('FINDING 5/5: an ordinary cursor still survives and still collapses its aliases (no regression of ITEM 3\'s actual win)', () => {
  const base = 'https://api.wyltekpool.com/api/v1/blocks';
  assert.strictEqual(canonicalQueryFor(`${base}?cursor=2026-08-24T00:00:00.000Z`),
    'cursor=2026-08-24T00%3A00%3A00.000Z',
    'an ordinary, in-range cursor must still survive canonicalisation');
  // Re-confirm the ITEM3 alias-collapse win still holds after this fix.
  const iso = cacheKeyFor(`${base}?cursor=2026-08-24T00:00:00.000Z`);
  const human = cacheKeyFor(`${base}?cursor=Aug 24 2026 UTC`);
  assert.strictEqual(iso, human, 'aliases of an ordinary instant must still collapse onto one key');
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

// --- Fix-round-3 (security review, 2026-08-24, final round) ---

test('ITEM4 consistency: every EXACT_PATHS and MINER_SUBPATHS member has an entry in the per-route param table', () => {
  // A route allowed by isAllowedPath but missing from KNOWN_PARAMS would
  // have ALL its query params silently stripped from both the cache key
  // and the forwarded request — fail-safe for caching, but fail-SILENT for
  // functionality (a future endpoint's params would just vanish with no
  // error). This pins EXACT_PATHS/MINER_SUBPATHS and KNOWN_PARAMS to the
  // SAME source of truth so a future divergence between them is caught
  // here rather than discovered as a mysteriously-ignored query param.
  for (const p of EXACT_PATHS) {
    assert.ok(Object.prototype.hasOwnProperty.call(KNOWN_PARAMS, p),
      `${p} is in EXACT_PATHS but has no KNOWN_PARAMS entry`);
  }
  for (const sub of MINER_SUBPATHS) {
    const key = `miner:${sub}`;
    assert.ok(Object.prototype.hasOwnProperty.call(KNOWN_PARAMS, key),
      `${key} is in MINER_SUBPATHS but has no KNOWN_PARAMS entry`);
  }
  assert.ok(Object.prototype.hasOwnProperty.call(KNOWN_PARAMS, 'miner:address'),
    'the bare /api/v1/miners/:address route has no KNOWN_PARAMS entry');
});

test('ITEM1 INVARIANT: cacheKeyFor is always host+pathname+canonicalQueryFor\'s own output — key and forwarded query can never diverge', () => {
  // Corpus spans valid, clamped, invalid, duplicated, empty-valued and
  // unknown-param cases across several endpoints, per the coordinator's
  // spec. Every prior test exercises ONE of cacheKeyFor/canonicalQueryFor;
  // this is the only test that checks they AGREE, which is the actual
  // architectural safety property Task 8's forwarding contract depends on.
  const corpus = [
    'https://api.wyltekpool.com/api/v1/pool',
    'https://api.wyltekpool.com/api/v1/pool?cursor=2026-08-24T00:00:00.000Z',   // known-elsewhere param, unknown here
    'https://api.wyltekpool.com/api/v1/blocks',                                  // empty query
    'https://api.wyltekpool.com/api/v1/blocks?limit=20',                        // valid
    'https://api.wyltekpool.com/api/v1/blocks?limit=999999',                    // clamped
    'https://api.wyltekpool.com/api/v1/blocks?limit=abc',                       // invalid, dropped
    'https://api.wyltekpool.com/api/v1/blocks?limit=20&limit=50',               // duplicated
    'https://api.wyltekpool.com/api/v1/blocks?limit=',                          // empty-valued
    'https://api.wyltekpool.com/api/v1/blocks?cachebust=1234',                  // unknown param name
    'https://api.wyltekpool.com/api/v1/blocks?cursor=epoch',                    // invalid cursor (Postgres-only literal)
    'https://api.wyltekpool.com/api/v1/blocks?cursor=2026-08-24T00:00:00.000Z&limit=10', // combined
    'https://api.wyltekpool.com/api/v1/miners/top?limit=999999',                // per-route clamp
    'https://api.wyltekpool.com/api/v1/miners/top?limit=',                      // empty-valued
    `https://api.wyltekpool.com/api/v1/miners/${ADDR}`,                         // no known params on this route
    `https://api.wyltekpool.com/api/v1/miners/${ADDR}?limit=20`,                // known-elsewhere param, unknown here
    `https://api.wyltekpool.com/api/v1/miners/${ADDR}/shares?window=24h`,       // valid enum
    `https://api.wyltekpool.com/api/v1/miners/${ADDR}/shares?window=bogus`,     // invalid enum
    `https://api.wyltekpool.com/api/v1/miners/${ADDR}/hashrate-window?hours=999`, // clamped
    `https://api.wyltekpool.com/api/v1/miners/${ADDR}/workers`,                 // no known params
    'https://api.wyltekpool.com/api/v1/payouts?limit=999999',                   // clamped
    'https://api.wyltekpool.com/api/v1/admin/payouts/pause?limit=1',            // disallowed path — invariant must still hold
    // LOW2: every entry above shares one already-lowercase, no-port host, so
    // the host component of the key was entirely unpinned — a future
    // hostname->host swap (which would silently fold the port into the key)
    // or a dropped .toLowerCase() would still pass every case above.
    'https://API.WylTekPool.com/api/v1/pool',                                    // uppercase host
    'https://api.wyltekpool.com:8443/api/v1/pool',                               // explicit port
  ];
  for (const url of corpus) {
    const u = new URL(url);
    const q = canonicalQueryFor(url);
    const expected = `https://${u.hostname.toLowerCase()}${u.pathname}${q ? '?' + q : ''}`;
    assert.strictEqual(cacheKeyFor(url), expected, `cacheKeyFor must equal host+pathname+canonicalQueryFor for ${url}`);
  }
});

test('ITEM2 decideRequest: an allowed path returns a consistent decision — key, canonical originUrl, ttl, bucket', () => {
  const url = 'https://api.wyltekpool.com/api/v1/blocks?limit=999999&cachebust=xyz';
  const d = decideRequest(url, 'https://origin.internal');
  assert.strictEqual(d.allowed, true);
  assert.strictEqual(d.ttl, 60);
  assert.strictEqual(d.bucket, 'feed');
  assert.strictEqual(d.key, cacheKeyFor(url));
  assert.strictEqual(d.originUrl, 'https://origin.internal/api/v1/blocks?limit=100');
});

test('ITEM2 decideRequest: a denied path never hands back a usable key or originUrl', () => {
  const d = decideRequest('https://api.wyltekpool.com/admin', 'https://origin.internal');
  assert.strictEqual(d.allowed, false);
  assert.strictEqual(d.key, undefined);
  assert.strictEqual(d.originUrl, undefined);
  assert.strictEqual(d.ttl, 0);
});

test('ITEM2 decideRequest: originUrl always carries the canonical query, never the raw one', () => {
  const d = decideRequest('https://api.wyltekpool.com/api/v1/blocks?cursor=epoch&limit=abc', 'https://origin.internal');
  assert.strictEqual(d.allowed, true);
  assert.strictEqual(d.originUrl, 'https://origin.internal/api/v1/blocks',
    'both params fail canonicalisation and must be dropped from the forwarded URL entirely, not passed through raw');
});

test('LOW1: decideRequest validates originBase unconditionally, whether the path is allowed or denied', () => {
  const deniedUrl = 'https://api.wyltekpool.com/admin';
  const allowedUrl = 'https://api.wyltekpool.com/api/v1/pool';
  for (const bad of [undefined, null, '', '//evil.com']) {
    assert.throws(() => decideRequest(deniedUrl, bad), /Invalid URL/,
      `a denied path must reject originBase=${JSON.stringify(bad)} too, not silently ignore it`);
    assert.throws(() => decideRequest(allowedUrl, bad), /Invalid URL/,
      `an allowed path must reject originBase=${JSON.stringify(bad)}`);
  }
});

test('LOW1: decideRequest builds originUrl via real URL construction, tolerating a trailing slash on originBase', () => {
  const url = 'https://api.wyltekpool.com/api/v1/blocks?limit=20';
  const withSlash = decideRequest(url, 'https://origin.internal/');
  const withoutSlash = decideRequest(url, 'https://origin.internal');
  assert.strictEqual(withSlash.originUrl, 'https://origin.internal/api/v1/blocks?limit=20');
  assert.strictEqual(withoutSlash.originUrl, 'https://origin.internal/api/v1/blocks?limit=20');
});
