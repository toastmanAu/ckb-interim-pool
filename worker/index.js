/**
 * index.js — public face of the pool API.
 *
 * Order: CORS -> allowlist -> cache -> rate limit -> origin.
 * All judgement lives in lib/decide.js so it can be unit tested; this file is
 * glue and I/O only.
 *
 * Cache runs BEFORE the rate limiter, not after: a cache HIT costs the
 * origin nothing, so it neither reads nor writes rate-limit KV state at
 * all — only a MISS (a request that is actually about to hit the origin)
 * touches the limiter. This is deliberate, not an optimisation: the
 * limiter's KV read-modify-write is non-atomic (see EFFECTIVE_LIMITS
 * below) and best-effort at best, so it is not what protects the origin
 * under load — the cache is. Burning limiter budget on requests the cache
 * would have absorbed for free only makes the limiter's already-loose
 * guarantee worse for no benefit.
 *
 * The origin URL and cache key both come from a single call to
 * `decideRequest` (lib/decide.js). That module derives both from the same
 * canonicalised query, so they can never disagree about what the response
 * under a given cache key actually is. Forwarding `url.search` or
 * `request.url`'s raw query directly to the origin — instead of
 * `decision.originUrl` — reopens the cache-poisoning class Task 7 closed;
 * do not do it.
 */
import { decideRequest, rateVerdict, corsHeadersFor, LIMITS } from './lib/decide.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function deny(status, message, cors) {
  return new Response(JSON.stringify({ error: message }), {
    status, headers: { ...JSON_HEADERS, ...cors },
  });
}

/**
 * Reconstruct `response` with `cors` headers applied and (optionally) an
 * `X-Cache` value stamped on top. Used anywhere a Response that already
 * exists (e.g. from `cache.match`) needs to leave this Worker — keeping the
 * rebuild in one place means a future stale/shadow-cache path can't
 * silently forget to re-apply CORS, which is what made a cached grant for
 * one Origin servable to another in the first place.
 */
function withCors(response, cors, xCache) {
  const r = new Response(response.body, response);
  for (const [k, v] of Object.entries(cors)) r.headers.set(k, v);
  if (xCache) r.headers.set('X-Cache', xCache);
  return r;
}

/**
 * Collapse an IPv6 address to its /64 prefix (the first four hextets, i.e.
 * the first 64 bits) for rate-limit bucketing. A routed /64 is the standard
 * allocation for essentially every VPS and cloud host, so keying the
 * limiter on the FULL address gives any such attacker 2^64 independent
 * buckets for free — unlimited concurrency against the one route that is
 * structurally hardest to cache (`/api/v1/miners/<addr>` with a fabricated
 * but regex-valid address). Bucketing by /64 instead closes that for free,
 * with no paid plan and no state beyond what the limiter already keeps.
 * IPv4 addresses are left whole (a /64 has no IPv4 analogue here).
 */
function ipv6Prefix64(ip) {
  const parts = ip.split('::');
  let groups;
  if (parts.length === 2) {
    // '::' is shorthand for one or more all-zero groups. Expand it so the
    // slice below always lands on the true first four groups regardless of
    // where the compression occurs (e.g. "2001:db8:1234:5678::1" and
    // "2001:db8:1234:5678:0:0:0:2" must both yield the same prefix).
    const head = parts[0] ? parts[0].split(':') : [];
    const tail = parts[1] ? parts[1].split(':') : [];
    const zeros = Array(Math.max(8 - head.length - tail.length, 0)).fill('0');
    groups = [...head, ...zeros, ...tail];
  } else {
    groups = ip.split(':');
  }
  return groups.slice(0, 4).join(':');
}

/** The key used to bucket rate limiting by client address (see ipv6Prefix64). */
function rateLimitBucketIp(ip) {
  if (typeof ip !== 'string' || !ip.includes(':')) return ip;
  return ipv6Prefix64(ip);
}

// LIMITS.miner (lib/decide.js) is the nominal budget for the one
// uncacheable-per-distinct-address route family
// (/api/v1/miners/<addr>[/sub]). rateVerdict's token bucket is a
// non-atomic KV read-modify-write: concurrent requests landing in the same
// rate-limit bucket within one colo can all read the same `prev` state and
// each decrement from it before any write lands, so a within-colo burst can
// exceed the nominal budget by roughly the number of requests in flight
// (this is on top of, and distinct from, the cross-colo KV-eventual-
// consistency slop the brief already accepts — Durable Objects are
// deliberately not used to close either). LIMITS.miner itself is left
// untouched in lib/decide.js (its tests pin the nominal value); the
// effective budget enforced here is intentionally lower to leave headroom
// for that slop on exactly the route the slop matters most for.
const EFFECTIVE_LIMITS = {
  ...LIMITS,
  miner: { ...LIMITS.miner, burst: Math.max(1, Math.ceil(LIMITS.miner.burst / 2)) },
};

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    const allowedOrigins = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (allowedOrigins.length === 0) {
      // Fails closed (no Origin is ever allowed) but SILENTLY: with no
      // env.ALLOWED_ORIGINS configured, every cross-origin fetch from the
      // site is starved of CORS headers and the whole site loses its data
      // with no diagnostic anywhere. Surface it loudly so a misconfigured
      // deploy is caught before it looks like an origin outage.
      console.error('worker misconfigured: env.ALLOWED_ORIGINS is unset or empty — no Origin will be allowed');
    }
    const cors = corsHeadersFor(origin, allowedOrigins);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return deny(405, 'method not allowed', cors);

    // decideRequest validates env.ORIGIN_BASE unconditionally (even for a
    // path that turns out to be denied) and throws TypeError('Invalid URL')
    // when it is missing or unparseable. A misconfigured deploy should fail
    // loudly and legibly to the operator, not leak a stack trace to the
    // public — so that throw becomes a logged, clean 500 here, never an
    // unhandled rejection.
    let decision;
    try {
      decision = decideRequest(request.url, env.ORIGIN_BASE);
    } catch (err) {
      console.error('worker misconfigured: env.ORIGIN_BASE invalid or missing', err);
      return deny(500, 'server misconfigured', cors);
    }

    // ── allowlist ────────────────────────────────────────────────────────────
    // decision.key and decision.originUrl are both undefined on this branch
    // (see lib/decide.js) — a denied path never gets a usable fetch target
    // or cache slot, so this returns before either is touched.
    if (!decision.allowed) return deny(404, 'not found', cors);

    // ── cache ────────────────────────────────────────────────────────────────
    // Checked BEFORE the rate limiter — see the module header. A HIT is
    // served with no KV touched at all (no read, no write): it costs the
    // origin nothing, so it is not counted against anyone's budget.
    const cacheKey = new Request(decision.key, { method: 'GET' });
    const cache = caches.default;
    const hit = await cache.match(cacheKey);
    if (hit) return withCors(hit, cors, 'HIT');

    // ── rate limit ───────────────────────────────────────────────────────────
    // Only reached on a cache MISS — this request is actually about to
    // fetch the origin, which is the traffic the limiter exists to bound.
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const rlKey = `rl:${decision.bucket}:${rateLimitBucketIp(ip)}`;

    // A KV outage must not take the cached feed endpoints down with it (they
    // need no KV at all once warm) — a failed read falls back to "no prior
    // state", exactly what rateVerdict already does for malformed input.
    let prev = null;
    try {
      prev = await env.RATE_LIMIT.get(rlKey, { type: 'json' });
    } catch (err) {
      console.error('rate-limit KV read failed; treating as no prior state', err);
      prev = null;
    }

    const verdict = rateVerdict(prev, Date.now(), EFFECTIVE_LIMITS[decision.bucket]);
    ctx.waitUntil(
      env.RATE_LIMIT.put(rlKey, JSON.stringify(verdict.state), { expirationTtl: 120 })
        .catch((err) => console.error('rate-limit KV write failed', err)),
    );
    if (!verdict.allowed) {
      return new Response(JSON.stringify({ error: 'rate limited' }), {
        status: 429,
        headers: { ...JSON_HEADERS, ...cors, 'Retry-After': String(verdict.retryAfter) },
      });
    }

    // ── origin ───────────────────────────────────────────────────────────────
    // Fetch decision.originUrl and NOTHING ELSE. Never touch url.search,
    // url.searchParams, or request.url's query here.
    let upstream;
    let body;
    try {
      // X-Pool-Edge: env.EDGE_SECRET (a Worker secret, set via `npx
      // wrangler secret put EDGE_SECRET` — never a plaintext [vars] value)
      // authenticates this Worker to the origin. origin-api.wyltekpool.com
      // is itself a publicly resolvable hostname behind Cloudflare's proxy
      // (a CDN, not an access control), so without this header anyone who
      // resolves it reaches src/api/api-server.js directly, with none of
      // this file's allowlist/rate-limit/cache. Only sent when the secret
      // is actually configured — an unset EDGE_SECRET (local dev, or before
      // the secret has been provisioned) omits the header entirely, and the
      // origin's own check (src/api/api-server.js) is a no-op unless
      // POOL_EDGE_SECRET is set there too, so this stays backwards
      // compatible with every deploy that hasn't opted in yet.
      const originHeaders = { 'Accept': 'application/json' };
      if (env.EDGE_SECRET) originHeaders['X-Pool-Edge'] = env.EDGE_SECRET;
      upstream = await fetch(decision.originUrl, { method: 'GET', headers: originHeaders });
      // A 404 is a definitive, cheap statement about state (this address
      // has no data) — it is cached just like a 200. A 5xx is a failure,
      // not a fact, and stays uncacheable; anything else not-ok is
      // collapsed to a generic 502 below rather than passed through, so a
      // prober can't distinguish origin 500 from 502 from 503.
      if (!upstream.ok && upstream.status !== 404) {
        return deny(502, 'pool API error', cors);
      }
      // Read the body inside this same try: fetch() resolves once headers
      // arrive, so a connection dropped mid-body throws here, not at the
      // call above — this must be caught the same way a network failure is.
      body = await upstream.text();
    } catch {
      // No stale-on-failure fallback: cache.match on this exact key was
      // already tried and missed a few lines above, and the Cache API never
      // serves an expired entry, so a second match here can only ever miss
      // too. An honest 503 beats a fallback that looks live but never
      // actually fires.
      return deny(503, 'pool API unavailable', cors);
    }

    // The origin's own `Cache-Control: no-store` is deliberately NOT
    // forwarded. That header is correct for the operator dashboard reading
    // live balances and wrong for the public edge; the Worker replaces it
    // rather than honouring it. No stale-while-revalidate either: nothing
    // in this Worker performs a background refresh, so SWR here would be
    // either inert or a silent extension of the deliberately short (15s/60s)
    // TTL on a page that shows balances and payouts.
    const cacheable = new Response(body, {
      status: upstream.status,
      headers: {
        ...JSON_HEADERS,
        'Cache-Control': `public, max-age=${decision.ttl}, s-maxage=${decision.ttl}`,
      },
    });
    ctx.waitUntil(cache.put(cacheKey, cacheable));

    const out = new Response(body, {
      status: upstream.status,
      headers: { ...JSON_HEADERS, 'Cache-Control': `public, max-age=${decision.ttl}` },
    });
    return withCors(out, cors, 'MISS');
  },
};

// Exported for direct unit testing of the rate-limit bucketing logic; not
// part of the Worker's runtime contract.
export { rateLimitBucketIp };
