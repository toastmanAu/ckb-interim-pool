/**
 * decide.js — every judgement the public API proxy makes, as pure functions.
 *
 * ESM, because Cloudflare Workers are ESM and worker/index.js imports this
 * directly. Kept free of Cloudflare runtime imports so `node --test` can cover
 * it without a bundler or Miniflare; index.js is thin glue over this.
 *
 * CONTRACT WITH TASK 8 (worker/index.js): call `decideRequest(request.url,
 * originBase)` and use ONLY its `originUrl` to fetch the origin — never
 * construct a fetch URL from `request.url`'s own query. `decideRequest`'s
 * `originUrl` and `key` are both derived from the exact same canonicalised
 * query (`canonicalQueryFor`), so they can never disagree about what the
 * response under `key` actually is. If Task 8 instead forwards the raw
 * request query while caching under the canonical `key` — the "obvious"
 * `fetch(new URL(request.url, ORIGIN))` — the key and the response stored
 * under it can describe two different requests: an unbounded param value
 * the origin treats identically to another gets cached once but requested
 * many ways (cache-bust), or a param the key silently drops but the raw
 * request still sends can make the origin compute something OTHER than
 * what the key promises (cache-poisoning — a single crafted request can
 * blank or corrupt a public feed for every visitor until the TTL expires,
 * or raise a 500 the origin logs per request). Both classes were found and
 * fixed in the 2026-08-24 security review. `isAllowedPath`, `ttlFor`,
 * `bucketFor`, `cacheKeyFor` and `canonicalQueryFor` remain individually
 * exported for testing and for any caller with a genuine need for one piece
 * in isolation, but `decideRequest` is the ONE integration point that makes
 * the safe path the only convenient one — it is not possible to get an
 * `originUrl` out of it without also getting the `key` that agrees with it.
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

// Numeric/enum bounds mirroring the origin's own validation (src/api/clamp-
// limit.js and the individual handlers in src/api/api-server.js). `limit`'s
// max is PER ROUTE (see KNOWN_PARAMS below) because the origin's own max
// differs by endpoint; everything else is uniform across the routes that
// accept it.
const LIMIT_MIN = 1;
const HOURS_MIN = 1;
const HOURS_MAX = 168;
const WINDOW_VALUES = new Set(['1h', '24h', '7d']);
const CURSOR_MAX_LEN = 40;

/**
 * Per-ROUTE knowledge of which query params can vary a cached response for
 * THAT route, and how to canonicalise each one. This is the single source
 * of truth for both cacheKeyFor and canonicalQueryFor — a param not listed
 * for a route is dropped from both the key and the origin-bound query for
 * a request to that route, regardless of its name being "known" elsewhere.
 *
 * A single global set of known param names (round 1's approach) is unsound:
 * the origin reads `cursor` only on /api/v1/blocks, so treating it as
 * "known" for e.g. /api/v1/pool lets `?cursor=<any of unboundedly many
 * parseable timestamps>` mint a fresh cache key for an identical response —
 * the exact cache-bust primitive C1 closed for `limit`, just spelled
 * `cursor` and left wide open elsewhere.
 *
 * Keyed by exact pathname for the EXACT_PATHS routes, and by
 * `miner:<sub-resource>` (or `miner:address` for the bare
 * /api/v1/miners/<addr> route) for the per-address routes, since those
 * don't have one fixed pathname. Bounds/route derived directly from
 * src/api/api-server.js (not modified by this fix — do not touch src/api/**).
 */
const KNOWN_PARAMS = {
  '/api/v1/pool': {},
  '/api/v1/network': {},
  '/api/v1/edges': {},
  '/api/v1/policy': {},
  // clampLimit(req.query.limit, { def: 25, min: 1, max: 50 })  — api-server.js:142
  '/api/v1/miners/top': { limit: { kind: 'limit', max: 50 } },
  // limit: Math.min(Math.max(parseInt(...,10),1),100) — api-server.js:97
  // cursor: req.query.cursor || null, used directly as a timestamptz bound — api-server.js:98
  '/api/v1/blocks': { limit: { kind: 'limit', max: 100 }, cursor: { kind: 'cursor' } },
  // clampLimit(req.query.limit, { def: 25, min: 1, max: 100 }) — api-server.js:115
  '/api/v1/payouts': { limit: { kind: 'limit', max: 100 } },
  'miner:address': {},
  'miner:workers': {},
  'miner:payouts': {},
  'miner:blocks': {},
  // window: ['1h','24h','7d'].includes(...) ? ... : '1h' — api-server.js:245
  'miner:shares': { window: { kind: 'window' } },
  // hours: Math.min(Math.max(parseInt(...,10),1),168) — api-server.js:220
  'miner:hashrate-window': { hours: { kind: 'hours' } },
};

/** Resolves a pathname to its key into KNOWN_PARAMS, or null if unrecognised. */
function routeKeyFor(pathname) {
  if (Object.prototype.hasOwnProperty.call(KNOWN_PARAMS, pathname)) return pathname;
  const segs = minerSegments(pathname);
  if (!segs || segs[3] === 'top') return null;   // '/api/v1/miners/top' handled above
  if (segs.length === 4) return 'miner:address';
  const key = `miner:${segs[4]}`;
  return Object.prototype.hasOwnProperty.call(KNOWN_PARAMS, key) ? key : null;
}

/** The param spec object for a pathname, or {} (no known params) if unrecognised. */
function paramSpecFor(pathname) {
  const key = routeKeyFor(pathname);
  return key ? KNOWN_PARAMS[key] : {};
}

/**
 * Canonicalise a single param's raw value the way the origin would treat
 * it. Anything that fails to validate is dropped (returns null) rather than
 * passed through, so it can never widen the cache key or forwarded-query
 * space.
 */
function canonicalizeValue(spec, raw) {
  switch (spec.kind) {
    case 'limit': {
      const n = parseInt(raw, 10);
      if (!Number.isFinite(n)) return null;
      return String(Math.min(Math.max(n, LIMIT_MIN), spec.max));
    }
    case 'window':
      return WINDOW_VALUES.has(raw) ? raw : null;
    case 'hours': {
      const n = parseInt(raw, 10);
      if (!Number.isFinite(n)) return null;
      return String(Math.min(Math.max(n, HOURS_MIN), HOURS_MAX));
    }
    case 'cursor': {
      // Length-check the RAW value first — reject an implausibly long
      // string regardless of what Date.parse makes of it.
      if (raw.length > CURSOR_MAX_LEN) return null;
      const ms = Date.parse(raw);
      // Postgres itself accepts non-ISO literals ('epoch', 'yesterday',
      // 'now', 'infinity') that Date.parse rejects — those are dropped
      // here, and because canonicalQueryFor drops them from the FORWARDED
      // query too, the origin is asked for (and returns, and caches) the
      // genuine bare-request result, not a mismatched empty/alternate page
      // (see NEW-C2).
      if (!Number.isFinite(ms)) return null;
      // Canonicalise to ONE ISO 8601 instant. Date.parse tolerates many
      // spellings of the same moment (a UTC offset vs. 'Z', human-readable
      // formats, loose separators like "2026=08=24"), which would otherwise
      // mint a distinct cache key — and a distinct forwarded literal — per
      // spelling for one identical result set.
      const iso = new Date(ms).toISOString();
      // toISOString() is NOT always Postgres-safe, despite appearances:
      // outside year 0001-9999 it emits ISO 8601 EXPANDED-YEAR form (a
      // leading +/- and a six-digit year, e.g. "+275760-09-13T...Z"), and
      // it emits year "0000" for the instant just before 0001-01-01.
      // Postgres's timestamptz parser rejects all of those
      // ('+010000-01-01T00:00:00.000Z'::timestamptz -> "ERROR: time zone
      // displacement out of range"), even though its own valid range
      // (4713 BC-294276 AD) is far wider than what it will accept in THIS
      // literal syntax — so a raw, Date.parse-tolerant spelling of one of
      // these out-of-range instants previously reached the database
      // verbatim and raised "invalid input syntax", a 500 plus a logged
      // error per crafted request (this is a REGRESSION from Round 2, which
      // forwarded such cursors raw and let Postgres's own wider native
      // range accept them; canonicalising to the expanded form broke that).
      // Only the ordinary 24-character YYYY-MM-DDTHH:MM:SS.sssZ form (year
      // 0001-9999) is safe to forward — anything else is dropped, exactly
      // like an unparseable cursor (see NEW-C2): the origin then computes
      // the genuine bare-request result instead of erroring.
      return (iso.length === 24 && !iso.startsWith('0000-')) ? iso : null;
    }
    default:
      return null;
  }
}

/** Last value for a possibly-duplicated param, or null if absent. */
function lastValue(searchParams, name) {
  const all = searchParams.getAll(name);
  return all.length ? all[all.length - 1] : null;
}

/**
 * The canonical query string (no leading `?`, or `''`) for a request. This
 * is BOTH what cacheKeyFor encodes into the cache key AND what Task 8 must
 * forward to the origin instead of the raw query — see the module header.
 *
 * Only params known for THIS SPECIFIC ROUTE (paramSpecFor) are considered;
 * everything else — an unknown param name, or a known name on a route that
 * doesn't read it — is dropped. A duplicated param resolves to its LAST
 * occurrence, matching the origin's own `Object.fromEntries(url.searchParams)`
 * (src/api/api-server.js:312), which overwrites earlier values with later
 * ones — round 1 used `.get()` (first value), which let two requests that
 * the origin treats identically hash to different cache keys (NEW-C1).
 * Values are written via URLSearchParams#set/#toString, which percent-
 * encodes correctly, rather than string interpolation.
 */
function canonicalQueryFor(urlString) {
  const u = new URL(urlString);
  const spec = paramSpecFor(u.pathname);
  const kept = new URLSearchParams();
  for (const name of Object.keys(spec).sort()) {
    const raw = lastValue(u.searchParams, name);
    if (raw === null) continue;
    const canon = canonicalizeValue(spec[name], raw);
    if (canon !== null) kept.set(name, canon);
  }
  return kept.toString();
}

/**
 * Normalised cache key. Built from EXACTLY canonicalQueryFor's output (see
 * that function and the module header) — never its own independent
 * canonicalisation — so the key can never describe a different request than
 * the one Task 8 forwards to the origin.
 */
function cacheKeyFor(urlString) {
  const u = new URL(urlString);
  const qs = canonicalQueryFor(urlString);
  return `https://${u.hostname.toLowerCase()}${u.pathname}${qs ? '?' + qs : ''}`;
}

/**
 * The single documented entry point for Task 8 (see the module header for
 * why). Bundles every judgement for one request:
 *
 * @param {string} urlString - the incoming request URL (its query is read
 *   but never forwarded verbatim — only its canonicalised form is).
 * @param {string} originBase - the origin's base URL, e.g.
 *   `https://internal-origin.example` (a trailing slash is tolerated). Must
 *   be a valid absolute URL — validated unconditionally (see below), even
 *   for a denied path that never uses it, so a caller gets the same loud
 *   failure regardless of what the request resolves to.
 * @returns {{
 *   allowed: boolean,
 *   key: (string|undefined),
 *   originUrl: (string|undefined),
 *   ttl: number,
 *   bucket: ('feed'|'miner'),
 * }} `key` and `originUrl` are both `undefined` when `!allowed` — a denied
 *   path never hands back a usable fetch target or cache slot, so using
 *   either without checking `allowed` first fails loudly (fetching
 *   `undefined`, or writing to a cache under an `undefined` key) instead of
 *   silently doing the wrong thing. `originUrl`, when present, is built
 *   from `originBase` + the request's pathname + `canonicalQueryFor`'s
 *   output — never the request's own raw query string.
 */
function decideRequest(urlString, originBase) {
  const u = new URL(urlString);
  // Validate originBase unconditionally, before the allowed/!allowed
  // branch — not only when a path happens to be allowed and originUrl is
  // actually built. Previously a missing/undefined originBase threw (via
  // `.endsWith` on undefined) ONLY for an allowed path, while a denied path
  // silently ignored it entirely; worse, a syntactically-present-but-wrong
  // originBase never threw at all: '' produced a bare relative originUrl
  // (no scheme/host), and '//evil.com' produced a protocol-relative one —
  // both silently wrong rather than loudly rejected. `new URL(originBase)`
  // throws for all of undefined/null/''/'//evil.com', and succeeds only for
  // a genuine absolute URL, so the failure mode no longer depends on an
  // orthogonal branch and can never silently construct a malformed target.
  new URL(originBase);
  const allowed = isAllowedPath(u.pathname);
  const ttl = ttlFor(u.pathname);
  const bucket = bucketFor(u.pathname);
  if (!allowed) {
    return { allowed: false, key: undefined, originUrl: undefined, ttl, bucket };
  }
  const key = cacheKeyFor(urlString);
  const qs = canonicalQueryFor(urlString);
  const originUrl = new URL(`${u.pathname}${qs ? '?' + qs : ''}`, originBase).toString();
  return { allowed: true, key, originUrl, ttl, bucket };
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
  isAllowedPath, ttlFor, cacheKeyFor, canonicalQueryFor, decideRequest, bucketFor,
  rateVerdict, corsHeadersFor, ALLOWED_ORIGINS, LIMITS, KNOWN_PARAMS,
  // EXACT_PATHS/MINER_SUBPATHS are exported solely so a test can assert
  // they stay in sync with KNOWN_PARAMS (see the consistency test) — they
  // are not part of the documented integration surface (use decideRequest).
  EXACT_PATHS, MINER_SUBPATHS,
};
