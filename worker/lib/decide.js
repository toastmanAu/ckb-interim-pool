/**
 * decide.js — every judgement the public API proxy makes, as pure functions.
 *
 * ESM, because Cloudflare Workers are ESM and worker/index.js imports this
 * directly. Kept free of Cloudflare runtime imports so `node --test` can cover
 * it without a bundler or Miniflare; index.js is thin glue over this.
 */

/** Exact public paths. Anything not listed here never reaches the origin. */
const EXACT_PATHS = new Set([
  '/api/v1/pool',
  '/api/v1/network',
  '/api/v1/edges',
  '/api/v1/blocks',
  '/api/v1/payouts',
  '/api/v1/policy',
  '/api/v1/miners/top',
]);

/** Sub-resources permitted under /api/v1/miners/<address>/ */
const MINER_SUBPATHS = new Set(['workers', 'shares', 'payouts', 'blocks', 'hashrate-window']);

/** Query parameters that may vary a cached response. Everything else is dropped. */
const KNOWN_PARAMS = new Set(['limit', 'cursor', 'window', 'hours']);

const ALLOWED_ORIGINS = ['https://wyltekpool.com', 'https://www.wyltekpool.com'];

const LIMITS = {
  // Generous for a human browsing; far below what scraping needs.
  feed:  { burst: 60, refillSeconds: 60 },
  // Tighter: unbounded cardinality, so it is the cache-hostile path.
  miner: { burst: 20, refillSeconds: 60 },
};

function minerSegments(pathname) {
  // typeof-guarded here (not just in isAllowedPath) so bucketFor/ttlFor
  // remain total functions regardless of call order — see I3.
  if (typeof pathname !== 'string') return null;
  if (!pathname.startsWith('/api/v1/miners/')) return null;
  const segs = pathname.split('/').filter(Boolean);   // api,v1,miners,<addr>[,<sub>]
  if (segs.length < 4 || segs.length > 5) return null;
  return segs;
}

function isAllowedPath(pathname) {
  if (typeof pathname !== 'string') return false;
  // `//` and a trailing slash both collapse under split('/').filter(Boolean)
  // into the same segments as a clean path, so without this guard the
  // allowlist accepts a string the origin never receives verbatim (see C3).
  // Fail closed on any of these shapes rather than trying to normalise them.
  if (pathname.includes('..') || pathname.includes('//')) return false;
  if (pathname.length > 1 && pathname.endsWith('/')) return false;
  if (EXACT_PATHS.has(pathname)) return true;
  const segs = minerSegments(pathname);
  if (!segs) return false;
  const addr = segs[3];
  if (addr === 'top') return segs.length === 4;          // handled by EXACT_PATHS
  if (!/^ckb1[a-z0-9]{10,120}$/.test(addr)) return false;
  return segs.length === 4 || MINER_SUBPATHS.has(segs[4]);
}

function ttlFor(pathname) {
  if (!isAllowedPath(pathname)) return 0;
  return bucketFor(pathname) === 'miner' ? 15 : 60;
}

function bucketFor(pathname) {
  const segs = minerSegments(pathname);
  if (segs && segs[3] !== 'top') return 'miner';
  return 'feed';
}

// Mirrors the clamping/validation the origin itself applies to each known
// param (src/api/clamp-limit.js and the handlers in src/api/api-server.js),
// so distinct raw values that the origin treats identically collapse onto
// one cache key instead of each minting a fresh one (see C1).
const LIMIT_MIN = 1;
const LIMIT_MAX = 100;       // largest max any endpoint uses; bounds the key space
const HOURS_MIN = 1;
const HOURS_MAX = 168;
const WINDOW_VALUES = new Set(['1h', '24h', '7d']);
const CURSOR_MAX_LEN = 40;

/**
 * Canonicalise a single known param's raw value the way the origin would
 * treat it. Anything that fails to validate is dropped (returns null)
 * rather than passed through, so it can never widen the cache key space.
 */
function canonicalizeParam(name, raw) {
  switch (name) {
    case 'limit': {
      const n = parseInt(raw, 10);
      if (!Number.isFinite(n)) return null;
      return String(Math.min(Math.max(n, LIMIT_MIN), LIMIT_MAX));
    }
    case 'window':
      return WINDOW_VALUES.has(raw) ? raw : null;
    case 'hours': {
      const n = parseInt(raw, 10);
      if (!Number.isFinite(n)) return null;
      return String(Math.min(Math.max(n, HOURS_MIN), HOURS_MAX));
    }
    case 'cursor':
      // Our own next_cursor is a timestamp string; reject anything that
      // doesn't parse as a date or is implausibly long.
      if (raw.length > CURSOR_MAX_LEN || !Number.isFinite(Date.parse(raw))) return null;
      return raw;
    default:
      return null;
  }
}

/**
 * Normalised cache key. Unknown query parameters are DROPPED, not preserved:
 * otherwise `?cachebust=<random>` produces a unique key per request, every
 * request misses, and the cache that protects the accounting database is
 * trivially bypassed by anyone who can append a query string.
 *
 * Known parameters are canonicalised (see canonicalizeParam) using only
 * their FIRST occurrence — matching the origin's own `searchParams.get` —
 * so a duplicate can't vary the key, and unboundedly many raw values that
 * clamp/parse to the same origin behaviour collapse onto one key (C1).
 *
 * The key is assembled with URLSearchParams, never string interpolation:
 * building it as `${k}=${v}` let a value containing `&` or `=` fabricate
 * extra key/value pairs in the key string itself, letting two semantically
 * different requests collide onto one cache entry — an attacker-controlled
 * cache-poisoning primitive (C2). URLSearchParams#toString() percent-encodes
 * correctly and can't be tricked into emitting a raw delimiter.
 */
function cacheKeyFor(urlString) {
  const u = new URL(urlString);
  const kept = new URLSearchParams();
  for (const name of [...KNOWN_PARAMS].sort()) {
    const raw = u.searchParams.get(name);   // first occurrence only
    if (raw === null) continue;
    const canon = canonicalizeParam(name, raw);
    if (canon !== null) kept.set(name, canon);
  }
  const qs = kept.toString();
  return `https://${u.hostname.toLowerCase()}${u.pathname}${qs ? '?' + qs : ''}`;
}

/**
 * Token bucket. `bucketState` is null on first use, otherwise
 * `{ tokens, updatedAt }` as returned by a previous call. `now` is epoch ms.
 *
 * `bucketState` is untrusted-ish (it round-trips through storage keyed by
 * IP), so it is validated rather than trusted verbatim: a non-finite
 * `tokens`/`updatedAt` — `{}`, `{tokens:NaN}`, `{tokens:-Infinity}`, a
 * stray string, etc. — previously propagated NaN through the arithmetic,
 * which either disabled rate limiting for that key forever (NaN < 1 is
 * false, so the request is allowed and NaN is written back) or produced a
 * Retry-After of Infinity. Malformed state now resets to a fresh full
 * bucket instead (see I1).
 */
function rateVerdict(bucketState, now, limits) {
  const { burst, refillSeconds } = limits;
  const ratePerMs = burst / (refillSeconds * 1000);

  const rawTokens = Number(bucketState?.tokens);
  const rawUpdatedAt = Number(bucketState?.updatedAt);
  const prev = (Number.isFinite(rawTokens) && Number.isFinite(rawUpdatedAt))
    ? { tokens: rawTokens, updatedAt: rawUpdatedAt }
    : { tokens: burst, updatedAt: now };

  const elapsed = Math.max(0, now - prev.updatedAt);
  const tokens = Math.min(burst, prev.tokens + elapsed * ratePerMs);

  if (tokens < 1) {
    const deficit = 1 - tokens;
    const computedRetryAfter = Math.ceil(deficit / ratePerMs / 1000);
    return {
      allowed: false,
      // Clamped so a pathological deficit can never surface as Infinity
      // or an absurdly large wait — refillSeconds is already the longest
      // time a full drain-to-refill can legitimately take.
      retryAfter: Math.min(refillSeconds, Math.max(1, computedRetryAfter)),
      state: { tokens, updatedAt: now },
    };
  }
  return { allowed: true, retryAfter: 0, state: { tokens: tokens - 1, updatedAt: now } };
}

/** Never emits a wildcard: the API is same-site only, by design. */
function corsHeadersFor(origin, allowedOrigins = ALLOWED_ORIGINS) {
  const headers = { 'Vary': 'Origin' };
  if (origin && allowedOrigins.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'GET, OPTIONS';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return headers;
}

export {
  isAllowedPath, ttlFor, cacheKeyFor, bucketFor, rateVerdict, corsHeadersFor,
  ALLOWED_ORIGINS, LIMITS, KNOWN_PARAMS,
};
