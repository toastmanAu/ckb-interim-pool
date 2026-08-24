# Public Website (wyltekpool.com) — Design

Status: approved 2026-08-24
Scope: public front + monitoring site for the interim custodial CKB PPLNS pool.

## 1. Purpose

Give the pool a public face at `wyltekpool.com` that lets a prospective miner:

1. understand what the pool is and that it is **operator-custodied**;
2. learn exactly how to point a rig at it;
3. verify the pool is alive and actually paying;
4. look up their own address, hashrate, balances and payouts.

The read-only monitoring API and an operator dashboard already exist
(`src/api/api-server.js`, `src/api/dashboard.html`). This project adds the
public surface those lack, and makes the API safe to expose.

## 2. Constraints and decisions

| Decision | Choice | Rationale |
|---|---|---|
| Site hosting | Cloudflare Pages, static, no build step | Site stays up and degrades gracefully when the pool is down |
| Public API face | Cloudflare Worker at `api.wyltekpool.com` | Rate limiting and caching must sit before origin bandwidth is spent |
| Origin exposure | `cloudflared` tunnel; no inbound ports | Hides the operator's home IP; survives a dynamic IP |
| Data freshness | 60s edge cache (15s for miner lookup) | Collapses the DoS surface; a minute is fresh enough for pool stats |
| Public miner identity | Truncated addresses (`ckb1qy...4f8x`) | Trust signal without bulk-harvestable customer list |
| Remote tester access | Tailscale tailnet | No public port, no DNS record, no IP exposure pre-launch |
| Site tech | Plain HTML/CSS/JS, multi-page | Matches repo's zero-devDependency, no-build-step ethos |

### 2.1 Non-goals

No accounts or login (the API is address-addressed, like a block explorer).
No websockets or live push (pointless behind a 60s cache). No charting
library. No analytics, i18n, or GeoDNS. No changes to stratum, accounting,
PPLNS or payout behaviour.

## 3. Architecture

```
wyltekpool.com      -->  Cloudflare Pages   (static, no build step)
                              | fetch()
api.wyltekpool.com  -->  Cloudflare Worker  (CORS / allowlist / rate limit / cache)
                              | cache miss only
                         cloudflared tunnel  (no inbound ports on the pool host)
                              |
                         api-server.js  -->  Postgres
```

The Worker is the only component on the public internet. The origin API
retains its current `no-store` operator semantics and is reachable only
through the tunnel and the operator's tailnet.

### 3.1 Trust boundaries

| Boundary | Enforcement |
|---|---|
| Public internet -> Worker | CORS origin check, route allowlist, per-IP rate limit |
| Worker -> origin | `cloudflared` tunnel; origin binds loopback/tunnel only |
| Origin -> Postgres | Existing credentials, unchanged; statement timeouts added |
| Operator -> origin dashboard | Tailscale only; never published in DNS |

The Worker holds **no credentials**. The tunnel is the trust boundary, so a
compromised Worker leaks no secret material and can only reach allowlisted
read-only routes.

## 4. Static site (`site/`)

Deployed by Cloudflare Pages from the `site/` directory of this repository.
Co-locating the site with the pool avoids the drift that a separate repo
guarantees (see §4.2).

### 4.1 Pages

| File | Purpose |
|---|---|
| `index.html` | Hero, live stat strip, region endpoint table, custodial disclaimer, CTA to Getting Started |
| `start.html` | Address and `ADDRESS.WORKER` format, endpoints, per-miner config examples, vardiff explanation, troubleshooting |
| `stats.html` | Pool stats, network, edges, recent blocks, top miners, payments feed |
| `miner.html` | Per-address lookup: hashrate, balances, workers, shares, payouts, blocks found |
| `faq.html` | PPLNS explained, fee, minimum payout, maturity, why balances sit immature, payout schedule |
| `terms.html` | Terms of service and custodial risk disclosure |

Shared assets: `site/assets/site.css`, `format.js`, `api.js`, `config.js`.

Separate documents rather than the existing tabbed SPA: each page gets a
real, linkable URL. `wyltekpool.com/start` is what gets pasted into a chat
thread. The existing `dashboard.html` remains a single-file operator tool
and is **not modified in behaviour**.

### 4.2 No hardcoded policy numbers

Fee, minimum payout, PPLNS window and maturity are rendered at runtime from
`GET /api/v1/policy`. No HTML file contains a literal fee or payout
threshold. Changing `POOL_FEE_BPS` in the systemd unit changes the
advertised fee. A pool advertising a fee it does not charge is
indistinguishable from fraud, and hardcoding is how that happens.

### 4.3 Shared formatting

`hash()`, `CKB()`, `ts()`, `state()`, `esc()` and `diffOf()` are extracted
from `dashboard.html` into `site/assets/format.js` and covered by unit
tests. The operator dashboard continues to work unchanged.

### 4.4 Launch gating

`site/assets/config.js` exports a single `LAUNCH_STATE` flag
(`'beta' | 'public'`). While `'beta'`, `start.html` presents stratum
endpoints as tester-only rather than an open invitation. This lets the site
go live before regional servers exist without implying the pool is
accepting public miners.

## 5. Cloudflare Worker (`worker/`)

Request handling order:

1. **CORS** — allow only `https://wyltekpool.com` and Pages preview
   origins; methods `GET`, `OPTIONS` only.
2. **Route allowlist** — an explicit list of permitted public paths.
   Anything else returns 404 without reaching the origin. This is an
   allowlist, not a passthrough, so an administrative route mounted on the
   same origin in future can never become publicly reachable.
3. **Rate limit** — per-IP token bucket, with a separate and tighter
   bucket for `/api/v1/miners/:address`, which has unbounded cardinality
   and is therefore cache-hostile. Mechanism is chosen in the
   implementation plan under one constraint: it must not require a paid
   Cloudflare plan. The limiter's verdict function stays pure and
   testable regardless of the backing store (see §5.1).
4. **Cache** — 60s for `/pool`, `/network`, `/edges`, `/blocks`,
   `/payouts`, `/miners/top`; 15s for `/miners/:address`.
   `stale-while-revalidate` so a brief origin outage serves last-known-good
   rather than an error.
5. **Forward** cache misses to the origin through the tunnel.

### 5.1 Testing without new dependencies

The repository has zero `devDependencies` and tests with `node --test`.
Worker decision logic — allowlist matching, cache-key normalisation,
rate-limit verdict, TTL selection — lives in a **pure module** with no
Cloudflare runtime imports, tested by `node --test`. The Worker entry point
is thin glue over that module. No vitest, Miniflare, or bundler is
introduced.

## 6. Origin API changes (`src/api/`)

| Change | Reason |
|---|---|
| Bound `round_work` by a time predicate | `api-server.js:41` performs an unbounded `sum(work_units)` over the whole `share_events` table — a full scan on the highest-volume table, on the most-requested endpoint. A defect today, independent of public exposure. |
| Configurable bind address (`POOL_API_BIND`, default `127.0.0.1`) | `main.js:23` currently hardcodes `0.0.0.0`. `cloudflared` connects to loopback, so the default suffices for public traffic; operator dashboard access over Tailscale uses `tailscale serve` rather than widening the bind. |
| Add statement timeouts to public queries | Prevents a slow query from holding a connection that the accounting path needs |
| New `GET /api/v1/payouts` | Pool-wide recent payout batches: truncated address, amount, `tx_hash`, `confirmed_at`. Bounded limit. |
| New `GET /api/v1/miners/top` | Truncated address, 1h/24h hashrate, worker count. Bounded limit (50). |
| New `src/api/truncate.js` | Pure address-truncation helper, unit tested |

### 6.1 Truncation is applied at the origin

The `/payouts` and `/miners/top` queries never select full payout addresses.
Truncating in the Worker or in browser JavaScript would leave the complete
customer list one request away from anyone who bypasses or misconfigures the
proxy; the privacy decision would be cosmetic. `/miners/:address` continues
to return the full address, since the caller supplied it.

### 6.2 `share_events` contention

`share_events` is the table PPLNS traverses to determine payouts. Anonymous
public reads against it contend with the accounting path that moves real
money. The 60s cache, the bounded queries and the statement timeouts exist
primarily to protect that path, not to make the website fast.

## 7. Deployment

| Component | Target |
|---|---|
| `site/` | Cloudflare Pages, root directory `site/`, no build command |
| `worker/` | Cloudflare Workers, route `api.wyltekpool.com/*` |
| Tunnel | `cloudflared` on the pool host (`deploy/proxy/cloudflared.yml` extended) |

### 7.1 DNS

| Record | Target | Proxy |
|---|---|---|
| `wyltekpool.com`, `www` | Pages | Proxied |
| `api.wyltekpool.com` | Worker route | Proxied |
| `<region>.wyltekpool.com` | stratum edges (unchanged) | DNS only (grey) |

Cloudflare's proxy is HTTP-only; stratum is raw TCP and must remain
grey-cloud. Region records are **not published on the site** while
`LAUNCH_STATE` is `'beta'`.

### 7.2 Remote testing before hiring servers

Testers join the operator's tailnet and connect to the edge over Tailscale.
No public stratum port is opened, no DNS record is created, and the home IP
is never exposed. The VPS proxy path (`deploy/proxy/setup-vps.sh`,
RUNBOOK §8) remains the production shape for public launch.

Each setup step in the implementation plan is written as verify-or-create,
so it is a no-op where the infrastructure already exists.

### 7.3 Residual exposure outside this project's control

If a CKB full node runs on the same connection, its P2P port gossips the
host's IP to network peers by design. No website-layer control affects
this. It is recorded here so it is decided deliberately before the pool is
publicised, not discovered afterwards.

## 8. Failure modes

| Condition | Behaviour |
|---|---|
| Origin down | Site loads; data panels show "unavailable"; Worker serves stale cache if present |
| Worker down | Site loads with no live data; Start, FAQ and Terms fully intact |
| Rate limited | `429` with `Retry-After`; friendly message, not a broken panel |
| Postgres slow | Statement timeout at origin; Worker falls back to stale cache |
| Miner address unknown | `404` from origin; page shows "no miner found for this address" |

Static content never depends on the API. That is the primary reason for
choosing Pages over serving the site from the API process.

## 9. Testing

| Layer | Approach |
|---|---|
| `truncate.js` | `node --test` unit tests, including boundary and malformed input |
| New API endpoints | `node --test` against Postgres, added to the `test:db` script |
| `round_work` bound | Regression test asserting the query is time-bounded |
| Worker decision module | `node --test` unit tests: allowlist, cache key, rate-limit verdict, TTL |
| `format.js` | `node --test` unit tests for the extracted helpers |
| Static pages | Smoke check that each page loads and renders with the API unreachable |

TDD applies: tests are written first and confirmed failing before
implementation, per the repository's development workflow.

## 10. Inputs required at implementation time

These are requirements, not open questions — implementation cannot complete
without them:

1. **Support channel URL** (Discord or Telegram) for `index.html`,
   `start.html` and `faq.html`. A public pool with no contact channel does
   not attract miners.
2. **Operator identity and jurisdiction** for the custodian clause in
   `terms.html`.

## 11. Security review triggers

This work touches public input handling, database queries and a financial
system's public surface. Per the repository's code-review standards it
requires a security review before merge, covering at minimum: the CORS
origin check, the route allowlist, rate-limit bypass, SQL parameterisation
in the two new endpoints, and confirmation that no full payout address is
reachable through a public feed.
