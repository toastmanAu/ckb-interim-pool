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
  if (!pathname.startsWith('/api/v1/miners/')) return null;
  const segs = pathname.split('/').filter(Boolean);   // api,v1,miners,<addr>[,<sub>]
  if (segs.length < 4 || segs.length > 5) return null;
  return segs;
}

function isAllowedPath(pathname) {
  if (typeof pathname !== 'string' || pathname.includes('..')) return false;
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

/**
 * Normalised cache key. Unknown query parameters are DROPPED, not preserved:
 * otherwise `?cachebust=<random>` produces a unique key per request, every
 * request misses, and the cache that protects the accounting database is
 * trivially bypassed by anyone who can append a query string.
 */
function cacheKeyFor(urlString) {
  const u = new URL(urlString);
  const kept = [...u.searchParams.entries()]
    .filter(([k]) => KNOWN_PARAMS.has(k))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  return `https://${u.hostname.toLowerCase()}${u.pathname}${kept ? '?' + kept : ''}`;
}

/**
 * Token bucket. `bucketState` is null on first use, otherwise
 * `{ tokens, updatedAt }` as returned by a previous call. `now` is epoch ms.
 */
function rateVerdict(bucketState, now, limits) {
  const { burst, refillSeconds } = limits;
  const ratePerMs = burst / (refillSeconds * 1000);
  const prev = bucketState || { tokens: burst, updatedAt: now };
  const elapsed = Math.max(0, now - prev.updatedAt);
  const tokens = Math.min(burst, prev.tokens + elapsed * ratePerMs);

  if (tokens < 1) {
    const deficit = 1 - tokens;
    return {
      allowed: false,
      retryAfter: Math.max(1, Math.ceil(deficit / ratePerMs / 1000)),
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
