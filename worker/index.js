/**
 * index.js — public face of the pool API.
 *
 * Order: CORS -> allowlist -> rate limit -> cache -> origin.
 * All judgement lives in lib/decide.js so it can be unit tested; this file is
 * glue and I/O only.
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

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    const cors = corsHeadersFor(origin, (env.ALLOWED_ORIGINS || '').split(',').filter(Boolean));

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return deny(405, 'method not allowed', cors);

    // decideRequest validates env.ORIGIN_BASE unconditionally (even for a
    // path that turns out to be denied) and throws TypeError('Invalid URL')
    // when it is missing or unparseable. A misconfigured deploy should fail
    // loudly and legibly to the operator, not leak a stack trace to the
    // public — so that throw becomes a clean 500 here, never an unhandled
    // rejection.
    let decision;
    try {
      decision = decideRequest(request.url, env.ORIGIN_BASE);
    } catch {
      return deny(500, 'server misconfigured', cors);
    }

    // ── allowlist ────────────────────────────────────────────────────────────
    // decision.key and decision.originUrl are both undefined on this branch
    // (see lib/decide.js) — a denied path never gets a usable fetch target
    // or cache slot, so this returns before either is touched.
    if (!decision.allowed) return deny(404, 'not found', cors);

    // ── rate limit ───────────────────────────────────────────────────────────
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const rlKey = `rl:${decision.bucket}:${ip}`;
    const prev = await env.RATE_LIMIT.get(rlKey, { type: 'json' });
    const verdict = rateVerdict(prev, Date.now(), LIMITS[decision.bucket]);
    ctx.waitUntil(env.RATE_LIMIT.put(rlKey, JSON.stringify(verdict.state), { expirationTtl: 120 }));
    if (!verdict.allowed) {
      return new Response(JSON.stringify({ error: 'rate limited' }), {
        status: 429,
        headers: { ...JSON_HEADERS, ...cors, 'Retry-After': String(verdict.retryAfter) },
      });
    }

    // ── cache ────────────────────────────────────────────────────────────────
    const cacheKey = new Request(decision.key, { method: 'GET' });
    const cache = caches.default;
    const hit = await cache.match(cacheKey);
    if (hit) {
      const r = new Response(hit.body, hit);
      for (const [k, v] of Object.entries(cors)) r.headers.set(k, v);
      r.headers.set('X-Cache', 'HIT');
      return r;
    }

    // ── origin ───────────────────────────────────────────────────────────────
    // Fetch decision.originUrl and NOTHING ELSE. Never touch url.search,
    // url.searchParams, or request.url's query here.
    let upstream;
    try {
      upstream = await fetch(decision.originUrl, { method: 'GET', headers: { 'Accept': 'application/json' } });
    } catch {
      const stale = await cache.match(cacheKey, { ignoreMethod: true });
      if (stale) {
        const r = new Response(stale.body, stale);
        for (const [k, v] of Object.entries(cors)) r.headers.set(k, v);
        r.headers.set('X-Cache', 'STALE');
        return r;
      }
      return deny(503, 'pool API unavailable', cors);
    }
    if (!upstream.ok) return deny(upstream.status, 'pool API error', cors);

    // The origin's own `Cache-Control: no-store` is deliberately NOT
    // forwarded. That header is correct for the operator dashboard reading
    // live balances and wrong for the public edge; the Worker replaces it
    // rather than honouring it.
    const body = await upstream.text();
    const cacheable = new Response(body, {
      headers: {
        ...JSON_HEADERS,
        'Cache-Control': `public, max-age=${decision.ttl}, s-maxage=${decision.ttl}, stale-while-revalidate=300`,
      },
    });
    ctx.waitUntil(cache.put(cacheKey, cacheable.clone()));

    const out = new Response(body, { headers: { ...JSON_HEADERS, ...cors, 'X-Cache': 'MISS' } });
    out.headers.set('Cache-Control', `public, max-age=${decision.ttl}`);
    return out;
  },
};
