# Pool Operator Runbook — CKB Interim Pool

Operational procedures for the custodial interim pool. Keep this current;
the launch gates (spec 07 §11) reference it.

## 1. Topology

```
miners ── stratum ── pool-edge (per region, next to a local CKB node)
                          │  mTLS NATS JetStream (per-edge creds)
                          ▼
              ingest (PostgreSQL) ── api/dashboard
                          │
                   payout worker (private, keys here only)
                          │
                   CKB node RPC (private)
```

Central services colocated on one hardened host (separate systemd units +
credentials so they can split later).

## 2. Startup order

0. One-off, before the first `pool-wallet` start — the unit runs as its own
   unprivileged user and nothing creates it:

   ```
   useradd --system --no-create-home --shell /usr/sbin/nologin pool-wallet
   ```

   Provision the externally generated key so only this service identity can
   read it. Never paste the key into a shell command or store it in the repo:

   ```
   install -d -o root -g pool-wallet -m 0750 /etc/wyltek-pool
   install -o pool-wallet -g pool-wallet -m 0600 /secure/offline/payout.privkey \
     /etc/wyltek-pool/payout.privkey
   stat -c '%U %G %a %n' /etc/wyltek-pool/payout.privkey
   ```

   The final line must report `pool-wallet pool-wallet 600`. The `pool` user
   that runs the NATS-facing accounting service must not be able to read it.
1. PostgreSQL → `deploy/pg-test.sh` (dev) or the prod instance; migrations
   run automatically by the ingest unit.
2. NATS (TLS) → `deploy/nats-server.conf` with certs from
   `deploy/gen-nats-tls.sh` (CA + server + per-edge + ingest client certs).
3. Ingest: `systemctl start pool-ingest` (waits/retries until the stream
   exists — edges may boot first).
4. Edges: `systemctl start pool-edge@<region>` — first edge creates the
   `POOL_V1` stream.
5. API: `systemctl start pool-api`.
6. Wallet: `systemctl start pool-wallet` — treasury reconciliation and capped
   payout batching. The shipped unit has `POOL_WALLET_ARMED=0`.
   **Allocation depends on this service.** A CKB cellbase pays the miner of
   N−11, so the pool's income is only known once the reconciler has matched
   block H's cellbase witness against the payout in H+11 and written a
   confirmed `treasury_receipts` row; `allocator.js` credits miners from
   that row and from nothing else. With `pool-wallet` down, found blocks sit
   in `MATURE` and no miner is ever credited — silently, unless the
   `WalletReconcilerStalled` / `WalletDown` alerts are wired up
   (`deploy/prometheus/`). With a key loaded but the unit unarmed, it may
   reserve a database payout batch but cannot call the broadcaster.
7. Before arming, run `poolctl wallet doctor`. Confirm the derived address,
   expected address, node/indexer health, caps, mature spendable balance and
   cold address. If cold sweeps are configured, also run
   `poolctl wallet sweep --dry-run` and verify the exact destination and
   protected float. Then create a systemd drop-in deliberately:

   ```
   systemctl edit pool-wallet
   # [Service]
   # Environment=POOL_WALLET_ARMED=1
   systemctl daemon-reload
   systemctl restart pool-wallet
   ```

   Re-run `poolctl wallet doctor` after any key, address, node, indexer, cap or
   cold-address change before restoring `POOL_WALLET_ARMED=1`.

Sanity: `curl localhost:9101/health` (ingest), `curl localhost:8083/api/v1/pool`
(api), `curl localhost:8082/health` (edge), `curl localhost:9102/health`
(wallet — before arming, expect `signing:true` and `armed:false`).

If `POOL_EDGE_SECRET` is set on the `pool-api` unit (see §8b), the api check
above returns `403 forbidden` — that is correct, not a fault. Use
`curl -H 'X-Pool-Edge: <secret>' localhost:8083/api/v1/pool` instead.

Before a wallet release, run `deploy/ckb-dev-test.sh` followed by
`npm run test:e2e`. This command deliberately fails if the dev node, its pool
key, or the destructive test database is missing; success means a real node
committed the signed payout and the recipient output and ledger settlement
were both verified.

## 3. Daily checks

- `poolctl ledger verify` — conservation across every allocated block.
- `poolctl wallet status` — reconciliation is keeping up.
  `blocks_awaiting_reconciliation` should be small and falling (it counts
  every block the reconciler still owes work on, immature ones included);
  a non-zero `blocks_with_voided_receipts` that does not clear means a
  payout was withdrawn by a reorg and no replacement has been found — check
  that block's H+11 cellbase against our lock.
  The wallet refuses every new payout when current confirmed/pending ledger
  liabilities exceed confirmed reconciled income. Treat any increment of
  `pool_wallet_insolvency_total` as an incident; do not release batches until
  the accounting discrepancy is understood.
- `deploy/check-stale.sh` — every service on the deployed commit: edge
  :8082, ingest :9101, wallet :9102 and api :9103. Exit 1 means stale
  (running old code — the incident condition); exit 3 means a service could
  not be reached, so nothing was verified for it.
- `poolctl events replay-status` — per-edge ingestion counts.
- Edge `/health` — `node_healthy` true, template age < 5min.
- Reject/stale rates on the dashboard vs baseline.

## 4. Failure procedures

### Edge down / region lost
- Other regions continue; miners pointed at the dead region should move to a
  backup endpoint (documented region hostnames, spec 06 §3).
- On recovery: start the unit; new boot id; spool replays unacked events.
- Verify: `poolctl events replay-status` catches the gap; alert
  `EdgeSequenceGap` clears.

### Central outage (NATS/PostgreSQL down)
- Edges keep mining; accepted shares spool locally (disk bounded).
- Restore NATS first (edges resume publishing), then PostgreSQL.
- Ingestion is at-least-once + idempotent — replay is safe; watch
  `pool_ingest_events_duplicate_total` for the expected surge.

### Event bus (NATS) down
- Edge spool grows; alert `EdgeSpoolNearCapacity` at 75%.
- If spool fills: the edge fails closed (stops accepting shares, /health
  reports unhealthy) — this is by design, not silent loss.

### Local CKB node down
- Edge stops issuing fresh work and marks itself unhealthy; miners see
  reconnect/temporary failure. Fix the node; edge recovers automatically.

### Payout failure
1. `poolctl payout inspect <batch-id>` — find the state.
2. A `RESERVED` batch has no signed transaction evidence and may be resumed
   by the worker. Do not manually construct a replacement.
3. `BUILT` means the signed transaction and hash were saved before the send
   attempt; `BROADCAST` means the node accepted it. In either state, inspect
   `payout_batches.tx_hash` and `raw_tx_or_ref`, then call `get_transaction`
   before doing anything else. Missing chain evidence is not proof that a
   send failed, so recovery leaves the batch unresolved and blocks new work.
4. Only `committed` advances the batch to `CONFIRMED`, consumes the pending
   reservation, posts `miner_paid`, and books the exact fee to `tx_fee`.
5. Escalate manually only with an `adjustment` ledger entry + reason.

### Release a HELD payout batch

1. Keep the wallet unarmed while reviewing. Inspect the batch reason, every
   recipient and amount, the rolling 24-hour spend, current miner balances and
   `poolctl wallet doctor` output. A release overrides the cap; it is not a
   routine retry button.
2. Run `POOL_OPERATOR_ID='<operator identity>' poolctl wallet approve <batch-id>`.
   It conditionally releases only a `HELD` batch and stamps the operator and
   release time. For emergency recovery on an older deployment, use one
   audited conditional database write, replacing both placeholders explicitly:

   ```sql
   UPDATE payout_batches
      SET state = 'RESERVED',
          released_by = '<operator identity>',
          released_at = now()
    WHERE id = '<batch uuid>' AND state = 'HELD'
   RETURNING id, state, held_reason, released_by, released_at;
   ```

   Exactly one row must be returned. Never edit `payout_items`: they preserve
   the exact proposal the operator reviewed. The wallet atomically reserves
   those items on its next tick; if balances changed, it returns the batch to
   HELD and requires a fresh approval.
3. Re-arm only after the returned audit row and wallet metrics are correct.

### Cold sweep failure

1. Keep the wallet unarmed while investigating. Inspect the newest
   `wallet_sweeps` row and the current `wallet_config` record.
2. `BUILT` means signed bytes and the hash were persisted before the send
   attempt; `BROADCAST` means the node accepted the transaction. Check the
   saved `tx_hash` with `get_transaction` before any manual action.
3. Missing chain evidence is not proof that the sweep failed. Leave the row
   unresolved; the worker blocks replacement sweeps until evidence appears.
4. A cold-address mismatch is a TOFU refusal, not a retryable broadcast
   error. Verify the address out-of-band before approving any record change.
5. The sweep amount is a fixed cold output with hot change, derived from the
   latest measured mature balance minus the hot float and all unpaid miner
   balances. Payout `RESERVED`/`BUILT`/`BROADCAST` work always blocks a sweep.

### Allocation stopped (blocks stuck MATURE)
1. `poolctl wallet status` — is `blocks_awaiting_reconciliation` growing?
2. `systemctl status pool-wallet`; `curl localhost:9102/metrics | grep ticks`.
   No ticks means the node RPC or PostgreSQL is unreachable — the service
   retries forever and records nothing rather than guessing an amount.
3. `poolctl wallet receipts <height>` — a `voided_at` row means the payout
   block changed (reorg at H+11). The reconciler records a replacement on a
   later tick and the block becomes allocatable again; nothing manual is
   needed unless it stays stuck.
4. A log line reading `NOT our block, recording nothing` means the chain
   serves a different block at that height than we recorded: the block was
   reorged out after being marked canonical. Verify with
   `poolctl block show <hash>` before any correction — never re-credit on a
   height whose block is not ours.

### Found block never becomes canonical
- `poolctl block show <hash>`; if `ORPHANED` no credits were posted (by
  design). If stuck in `NODE_ACCEPTED`, check the tracker's node access.

## 5. Backup / restore drill (monthly)

1. `deploy/backup.sh` → dump file.
2. Stop ingest/API/wallet units.
3. `deploy/restore.sh <dump>` (confirm with RESTORE).
4. Start units; ingest replays the stream to catch up.
5. `poolctl ledger verify`; compare `poolctl events replay-status` to
   pre-backup state.

## 6. Upgrade procedure

1. Deploy to one non-critical/test region first; verify miner compatibility
   and share rates (K7 acceptance checklist).
2. Rolling restart of regions (`systemctl restart pool-edge@<region>` — each
   restart gets a new boot id; job ids cannot collide across restarts).
3. Accounting schema migrations are backward compatible with at least the
   deployed edge event schema (spec 06 §12).

## 7. Secrets map

| Secret | Location | Never on |
|---|---|---|
| NATS CA + edge client certs | edge hosts `/etc/wyltek-pool/nats-tls/` | CI, repo |
| NATS server key + CA key | central NATS host | edges, repo |
| DB password | central host env | edges, repo, dashboard JS |
| Payout key | wallet host only (`POOL_WALLET_KEY`, mode `0600`, owner `pool-wallet`) | edges, api, accounting user, CI |
| CKB RPC | private network only | public internet |

## 8. Public endpoints without exposing the home IP

Explicit region hostnames are mandatory (spec 06 §3 — ASIC DNS caching
varies). To keep the operator's direct IP private when community miners
connect:

- **Baseline**: `au.wyltekpool.com:3333` → A record → home IP. Simplest, but
  the IP is discoverable via DNS and port scans.
- **Recommended**: cheap region VPS running a TCP reverse proxy
  (`deploy/proxy/setup-vps.sh` — one-shot installer — or
  `nginx-stream.conf`/`haproxy.cfg`) over WireGuard/Tailscale to the
  edge. Miners only ever see the VPS IP; enables DDoS absorption and
  per-IP rate limiting at the proxy itself.
  Optional PROXY protocol (real miner IPs at the edge): only when the
  edge is not also serving direct LAN miners (the K7 would break, since
  it connects without a PROXY header).
- **Strongest**: Cloudflare Spectrum (paid, anycast TCP — the origin IP
  is never exposed; `deploy/proxy/cloudflared.yml` shows the free
  tunnel variant, which is HTTP-oriented and less suitable for stratum).

Public surface from the edge host: **only the stratum port** (default
3333). The stats/metrics port binds 127.0.0.1 in the region config; the
CKB node RPC (8114) is never exposed outside the private network.

### Deploying the AU proxy (IP hiding before inviting miners)

1. **VPS**: any cheap provider (1 vCPU / 512 MB is ample for a TCP proxy).
   Install WireGuard (or Tailscale) on both the VPS and the home host;
   bring the tunnel up and note the home host's tunnel IP (e.g.
   `10.0.0.2`).
2. **Proxy**: on the VPS run
   `TUNNEL_IP=10.0.0.2 ./deploy/proxy/setup-vps.sh` — installs nginx,
   writes the stream config (with per-IP `limit_conn 8`), opens :3333.
   **CVE floor:** the script refuses (and stops nginx) below the patched
   NGINX2Root revision — noble `1.24.0-2ubuntu7.21`, jammy
   `1.18.0-6ubuntu14.24`. USN-9159-1 alone (7.20 / 14.23) is NOT enough: it
   misses CVE-2026-123640. Ubuntu backports, so `nginx -v` still says
   1.24.0 — check with `dpkg -l nginx libnginx-mod-stream`. Other releases
   need `NGINX_MIN_VERSION=<fixed revision>`. It also removes the default
   :80 site (the proxy is stream-only) and installs unattended-upgrades.
3. **DNS**: `A au.wyltekpool.com` → the VPS public IP, **grey cloud**.
4. **HOME FIREWALL (critical)**: allow TCP :3333 **only** from the VPS
   tunnel IP; drop it from the public Internet. If the home IP ever
   leaks, the edge is still unreachable directly — the proxy stays the
   only way in. (The same applies to the CKB node RPC: 8114 remains
   private-network only.)
5. Test: `nc -v au.wyltekpool.com 3333` from outside → connects; the
   edge's `/health` shows the session coming from the VPS tunnel IP.
6. Optional later: `limits.proxyProtocol: true` on the edge + nginx
   `proxy_protocol on` — then real miner IPs reach the edge limits. Only
   after the K7 path is separated (it connects directly on the LAN
   without a PROXY header).

## 8b. Public website and API deployment

The public website (`site/`) and read-only API (`src/api/`, fronted by a
Cloudflare Worker in `worker/`) are a separate surface from the mining
endpoints in §8/§9 — this section covers *those*, not stratum. Full design:
`docs/superpowers/specs/2026-08-24-public-site-design.md`.

**Shape of the deployment:**

- **Port is 8083, not 8080.** An unrelated service binds `0.0.0.0:8080` on the
  pool host at boot, so the API can never claim it. Three places must agree:
  `POOL_API_PORT` in `deploy/systemd/pool-api.service` (or its host drop-in),
  the ingress port in `deploy/proxy/cloudflared.yml`, and the compose host port.
- **`pool-api` runs from a separate tree.** `/opt/wyltek-pool` is pinned to an
  older commit whose `src/api/main.js` hardcodes `listen(port,'0.0.0.0')` and
  ignores `POOL_API_BIND`. Since `GET /` is the operator dashboard, running that
  build would publish untruncated miner data on the LAN. `pool-api` therefore
  runs from `/opt/wyltek-pool-api` (see its `DEPLOYED_COMMIT`), while the wallet
  stays pinned. **Verify after any redeploy:** `ss -ltn | grep 8083` must show
  `127.0.0.1:8083`, never `0.0.0.0:8083`.
- The pool host runs `pool-api` (`deploy/systemd/pool-api.service`) bound to
  `127.0.0.1:8083` — `POOL_API_BIND` now **defaults to loopback** in
  `src/api/main.js` (it used to be easy to leave wide open; an explicit
  override is required to bind anything else). Nothing on the pool host
  listens on a public interface for this API.
- `cloudflared` (`deploy/proxy/cloudflared.yml`) makes an *outbound* tunnel
  from the pool host to Cloudflare and exposes the origin at
  `https://origin-api.wyltekpool.com`, forwarding to `http://127.0.0.1:8083`.
  No inbound port is opened on the pool host or the home router for this.
  Stratum (`:3333`) is deliberately **not** in this tunnel — it is raw TCP
  and the free Cloudflare plan proxies HTTP only.
- **`origin-api.wyltekpool.com` is itself a publicly resolvable hostname.**
  `cloudflared tunnel route dns` publishes it in DNS, and it will appear in
  Certificate Transparency logs — Cloudflare's proxy in front of it is a
  CDN, not an access control. Left alone, anyone who resolves that name
  reaches `src/api/api-server.js` directly on `http://127.0.0.1:8083` with
  **none** of the Worker's route allowlist, rate limiter, or cache — and
  `GET /` on that server is the **operator dashboard** (full, untruncated
  miner data), so this would publish it. The fix is a shared secret: the
  Worker sends `X-Pool-Edge: <EDGE_SECRET>` on every origin fetch
  (`worker/index.js`), and `api-server.js` rejects any request whose
  `X-Pool-Edge` header doesn't match `POOL_EDGE_SECRET` (timing-safe
  comparison), when that env var is set and non-empty. **Both sides are
  opt-in and backward compatible**: an unset `POOL_EDGE_SECRET` (the
  default, see `deploy/systemd/pool-api.service`) skips the check
  entirely, so local dev and the test suite keep working unchanged. Note
  what setting it DOES cost: the gate is unconditional on the header, so
  browser access to the operator dashboard at `/` stops working (Tailscale
  cannot inject a header) and operator checks become
  `curl -H 'X-Pool-Edge: <secret>' ...`. Do not exempt loopback to get the
  dashboard back — cloudflared connects over loopback, so that exemption
  reopens the very bypass this closes. Provision the Worker's half with
  `npx wrangler secret put EDGE_SECRET` (see `worker/wrangler.toml`) and
  set the *same value* as `POOL_EDGE_SECRET` on the `pool-api` unit —
  **before** step 4 below, and before this tunnel hostname is ever
  reachable from the outside.
- A Cloudflare Worker (`worker/index.js`, decision logic in
  `worker/lib/decide.js`) is the **only public face** of the API, at
  `https://api.wyltekpool.com`. It is not a plain reverse proxy: it runs a
  route allowlist, a token-bucket rate limiter (bucketed by client IP, with
  IPv6 collapsed to its /64 to stop a single VPS/cloud tenant from getting
  2^64 free buckets), a per-endpoint response cache (`/api/v1/*` feed
  routes cached 60s, per-address `/api/v1/miners/<addr>...` routes cached
  15s and rate-limited tighter — `EFFECTIVE_LIMITS` in `index.js` halves the
  nominal miner-route burst to leave headroom for the rate limiter's
  non-atomic KV read-modify-write), and negative caching of upstream 404s
  (a 404 is a fact about state and is cached like a 200; a 5xx is a
  failure and is never cached). Everything the Worker decides is
  centralised in one function, `decideRequest`, precisely so the cache key
  and the URL fetched from the origin can never describe two different
  requests (the cache-poisoning class closed in the 2026-08-24 security
  review — see the header comment in `worker/lib/decide.js`).
- The rate limiter and the Worker's KV-backed state use the Cloudflare KV
  namespace bound as `RATE_LIMIT` in `worker/wrangler.toml`. **This
  namespace (id `8f6b88b4fdf841a0a58b213d609c3c8b`) was already created on
  the operator's Cloudflare account earlier in this plan, under a narrower
  authorisation than a full deploy** — the operator does not need to create
  it again. The only remaining step is to confirm it is bound: `id` in
  `worker/wrangler.toml` under `[[kv_namespaces]]` must match a namespace
  that actually exists in the account (Workers & Pages → KV in the
  dashboard).
- **The rate limiter's real guarantee is weaker than "N requests per
  window."** It writes to KV on every request that is a cache MISS (a
  cache HIT skips the KV write entirely — the response is already served
  from cache with no origin fetch to protect), and that write is a
  non-atomic read-modify-write: concurrent requests from the same
  IP/bucket landing in the same Cloudflare colo within one round trip can
  all read the same prior state and each decrement from it before any
  write lands, so a fast, concurrent burst from one IP can exceed the
  nominal budget by roughly the number of in-flight requests. Cross-colo
  KV propagation adds further slop on top of that. Durable Objects would
  close this properly but are deliberately not used here (added
  operational/cost complexity not justified for an interim pool) — the
  **cache**, not the limiter, is the primary protection for the origin:
  every cacheable route is cheap to serve from Cloudflare's edge regardless
  of how many requests arrive, and the free-tier KV daily write quota can
  in practice render the limiter inert on a busy day without that being a
  misconfiguration. Treat the limiter as a courtesy throttle for casual
  abuse, not a hard cap.
- The site (`site/`, six static pages, no build step) deploys to Cloudflare
  Pages with an empty build command and build output directory `site`.
- Before this goes public: `site/assets/config.js` currently has
  `LAUNCH_STATE = 'beta'` and `SUPPORT_URL = ''`. The site intentionally
  does not invite public miners while that holds. `test/site-pages.test.mjs`
  enforces the pairing — it fails if `LAUNCH_STATE` is ever `'public'` while
  `SUPPORT_URL` is still empty, so a real support channel URL must be set
  *before* flipping `LAUNCH_STATE`, not after.
- Pre-launch tester access to stratum is over **Tailscale only**
  (`tailscale up` on the pool host, testers added to or shared into the
  tailnet, given `stratum+tcp://<tailscale-ip>:3333`) — there is no public
  stratum port until servers are hired for a real regional edge (§8/§9).

### Deployment checklist (operator-run)

Every step below is verify-or-create: if the resource already exists and
matches, confirm and move on. **Run these in order — later steps assume
earlier ones passed.** The steps marked **STOP IF** are safety-critical:
do not continue past a failing one.

1. **Cloudflare zone.** Confirm `wyltekpool.com` is on Cloudflare and its
   nameservers are delegated (§10b). If not yet added, add the zone and
   point the registrar's nameservers at Cloudflare's before continuing —
   propagation takes roughly 10 minutes and blocks every later step.

2. **Tunnel config.** Already done as part of this commit:
   `deploy/proxy/cloudflared.yml` targets `origin-api.wyltekpool.com` →
   `http://127.0.0.1:8083`, with stratum intentionally excluded. Nothing
   further to write here except the `credentials-file` id — the operator
   runs the tunnel setup commands in step 4.

3. **Set the shared edge secret — BEFORE any public hostname exists.**
   This step used to come after the tunnel, so that the tunnel could be
   verified with an unauthenticated `curl`. That ordering opened a window
   in which `origin-api.wyltekpool.com` resolved publicly and answered
   *anyone* with no credential — including `GET /`, the operator dashboard,
   with untruncated miner addresses. The window was as long as the operator
   took over the next two commands, and the hostname is in Certificate
   Transparency logs permanently either way. Nothing is lost by doing it
   first: see step 4 for how the tunnel gets verified without it.

   Generate one random value and put it in both places. From `worker/`:
   ```
   npx wrangler secret put EDGE_SECRET     # paste the value
   ```
   Then on the pool host, the **same value** in
   `deploy/systemd/pool-api.service` (or its host drop-in):
   ```
   Environment=POOL_EDGE_SECRET=<the same value>
   ```
   ```
   sudo systemctl daemon-reload && sudo systemctl restart pool-api
   ```

   Verify the gate is live, over loopback, before anything is public:
   ```
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8083/api/v1/pool
   curl -s -o /dev/null -w '%{http_code}\n' -H "X-Pool-Edge: <the value>" \
        http://127.0.0.1:8083/api/v1/pool
   ```
   Expected: `403` then `200`. **STOP IF the first returns 200** — the
   secret is not on the running process. A unit file edited on disk with no
   `daemon-reload`/`restart` is the usual cause; `systemctl show -p
   Environment pool-api` shows what the process actually has.

   Note this gate covers `/health` and `/` too, so browser access to the
   dashboard over Tailscale stops working from here on — operator checks
   become `curl -H 'X-Pool-Edge: ...'`. That is deliberate; see the note at
   the top of `src/api/main.js`. `deploy/check-stale.sh` is unaffected: it
   reads `pool-api` on its own loopback metrics port (`:9103`), which is
   not gated and is not forwarded by the tunnel.

4. **Start the tunnel and verify through it.**
   On the pool host:
   ```
   cloudflared tunnel login        # once, if not already authorised
   cloudflared tunnel create pool  # once, if the tunnel doesn't exist
   cloudflared tunnel route dns pool origin-api.wyltekpool.com
   cloudflared tunnel run pool
   ```
   `deploy/proxy/cloudflared.yml` ships with a placeholder
   `credentials-file: /root/.cloudflared/<tunnel-id>.json` — replace
   `<tunnel-id>` with the id `tunnel create` prints, or the tunnel will not
   start.

   From any machine:
   ```
   curl -s -o /dev/null -w '%{http_code}\n' https://origin-api.wyltekpool.com/api/v1/policy
   curl -s -H "X-Pool-Edge: <the value>" \
        https://origin-api.wyltekpool.com/api/v1/policy | head -c 200
   ```
   Expected: `403`, then JSON policy output.

   The `403` is the load-bearing result, and it proves two things at once:
   the request reached the origin (so the tunnel and DNS route work), and
   the gate rejected it (so the hostname is not an open door). A connection
   error instead means the tunnel is down or DNS has not propagated; a
   `200` on the first command means `POOL_EDGE_SECRET` is not enforced —
   **STOP and fix that before continuing**, because that hostname is now
   public. If the second command fails but the first returned `403`, the
   two secrets do not match: re-check both.

5. **STOP IF: confirm the origin is NOT reachable directly, on EITHER
   public path.** First, from *outside* the home network (e.g. a phone on
   mobile data, or a remote host):
   ```
   curl -s --max-time 5 http://<your-public-ip>:8083/api/v1/pool
   ```
   Expected: connection refused or timeout — no output.
   **If this returns JSON, STOP and fix before continuing.** It means the
   API is still bound to `0.0.0.0` (not loopback) and the home IP is
   directly exposed on the public internet. Fix `POOL_API_BIND`, restart
   `pool-api`, and re-run this check before touching anything downstream.

   Second — **the check above does NOT cover this and passing it proves
   nothing about it**: `origin-api.wyltekpool.com` is itself a publicly
   resolvable hostname (it's in DNS now, and will be in Certificate
   Transparency logs), and Cloudflare's proxy in front of it is a CDN, not
   an access control. Step 4 already required a `403` there, so this is a
   re-check of the one surface that leaks most if the gate ever regresses:
   ```
   curl -s https://origin-api.wyltekpool.com/ | head -c 200
   ```
   Expected: **not** the operator dashboard HTML (no `<title>`, no
   dashboard markup) — a short `{"error":"forbidden"}` JSON body instead.
   **If this returns the dashboard, STOP.** The origin, with no address
   truncation, is readable by anyone on the internet. Confirm
   `POOL_EDGE_SECRET` is set on the *running* process (`systemctl show -p
   Environment pool-api`, not just the file on disk) and re-check before
   continuing.

6. **Deploy the Worker.**
   ```
   cd worker && npx wrangler deploy
   curl -s https://api.wyltekpool.com/api/v1/policy | head -c 200
   ```
   Expected: the same JSON as step 4's authenticated request, now served
   via the Worker at the public hostname with no header of your own — the
   Worker holds `EDGE_SECRET` and adds `X-Pool-Edge` itself. If this
   returns `403`, the Worker's secret does not match the origin's.

7. **STOP IF: verify the allowlist and rate limiter in production.**
   ```
   curl -s -o /dev/null -w '%{http_code}\n' https://api.wyltekpool.com/admin
   curl -s -o /dev/null -w '%{http_code}\n' https://api.wyltekpool.com/api/v1/pool
   for i in $(seq 1 80); do curl -s -o /dev/null -w '%{http_code} ' https://api.wyltekpool.com/api/v1/miners/top; done; echo
   ```
   Expected: `404` for `/admin` (not on the allowlist in `decide.js`);
   `200` for `/api/v1/pool`; the burst loop shows `200`s then `429`s once
   the token bucket drains (the effective burst for this route is 60/60s —
   see `LIMITS.feed` in `worker/lib/decide.js`). **The `/admin` and
   `/api/v1/pool` checks are hard STOP-IFs** — either result being wrong
   means the allowlist itself is misconfigured or not deployed.
   The burst-loop check is **not** a hard STOP-IF in the same way: if it
   never returns a `429`, treat that as a signal to investigate, not
   proof of a broken deploy. As documented above (the KV bullet in §8b),
   the rate limiter's KV write only happens on a cache MISS and is
   inherently best-effort (non-atomic read-modify-write, cross-colo KV
   propagation slop, and a free-tier daily write quota that can make it
   go quiet under load) — the **cache** is what actually protects the
   origin here, not the limiter. A missing `429` in this specific 80-request
   single-IP burst is most often the cache serving every request as a HIT
   before the limiter's KV write for the first request has even
   propagated, which is expected, not a defect. Investigate the KV
   namespace `id` in `worker/wrangler.toml` (against step 8b's KV note
   above) only if you have independent reason to suspect it — do not
   block the deploy on this check alone.

8. **STOP IF: verify caching, including the cache-bust probe.**
   ```
   curl -s -D - -o /dev/null https://api.wyltekpool.com/api/v1/pool | grep -i x-cache
   curl -s -D - -o /dev/null https://api.wyltekpool.com/api/v1/pool | grep -i x-cache
   curl -s -D - -o /dev/null 'https://api.wyltekpool.com/api/v1/pool?cachebust=12345' | grep -i x-cache
   ```
   Expected: `MISS`, then `HIT`, and **the third request is also `HIT`** —
   this is the load-bearing check. `cachebust` is not a parameter
   `/api/v1/pool` recognises, so it must be dropped from the cache key
   exactly like every other unknown parameter; a `HIT` here proves an
   attacker (or a confused browser extension) cannot force a fresh origin
   fetch, or a distinct cache slot, by appending an arbitrary query string.
   **If the third request shows `MISS`, STOP** — `cacheKeyFor` in
   `worker/lib/decide.js` is not being applied correctly, which reopens the
   cache-poisoning/cache-bust class the 2026-08-24 security review closed.

9. **Deploy the site to Cloudflare Pages.** In the dashboard: Workers &
   Pages → Create → Pages → connect this repository. Build command: leave
   empty. Build output directory: `site`. Deploy, then add the custom
   domain `wyltekpool.com` (and `www`). Pages picks up `site/_headers`
   automatically and applies `X-Content-Type-Options`, `Referrer-Policy`
   and `X-Frame-Options` to every response — nothing further to configure.
   **Follow-up, not done here:** `site/_headers` deliberately ships no
   `Content-Security-Policy`. Every page's inline `<script type="module">`
   would need per-page script hashes (or a nonce, which a static Pages
   deploy with no build step can't inject per-request) before a CSP could
   be added without breaking the site — worth doing later, but a larger
   change than this pass.

10. **End-to-end check in a browser, including graceful degradation.**
   Open `https://wyltekpool.com`. Confirm: pool cards populate; no CORS
   error in the console; `/start.html` shows the private-beta notice (this
   is `LAUNCH_STATE` doing its job — see above); `/stats.html` shows only
   truncated addresses; `/miner.html` finds a known address. Then: stop the
   tunnel on the pool host, hard-reload the site, and confirm pages still
   render with a "Pool data unavailable right now" message rather than
   breaking. Restart the tunnel afterward.

11. **STOP IF: confirm no full address is reachable through a public feed.**
    ```
    curl -s https://api.wyltekpool.com/api/v1/payouts | grep -o 'ckb1[a-z0-9]*' | awk '{ print length }' | sort -u
    curl -s https://api.wyltekpool.com/api/v1/miners/top | grep -o 'ckb1[a-z0-9]*' | awk '{ print length }' | sort -u
    ```
    Expected: only short lengths. `grep -o 'ckb1[a-z0-9]*'` stops matching at
    the truncation ellipsis, so a correctly-truncated address yields a
    6-character match (`KEEP_LEADING` in `src/api/truncate.js`) — the point
    is *one consistent short length*, never a full bech32m address (a real
    `ckb1...` mainnet address is on the order of 46+ characters).
    **Any full-length CKB address in this output is a privacy defect —
    STOP and fix Task 4 or 5 before this goes any further.** A full payout
    address in a public feed is deanonymisation of a miner's earnings.

11. **STOP IF: set up Tailscale tester access and confirm stratum stays private.**
    ```
    tailscale up   # verify-or-create, on the pool host
    ```
    For each tester: share the tailnet node or add them to the tailnet,
    and give them `stratum+tcp://<tailscale-ip>:3333` — never the public IP.
    Then, from outside the network:
    ```
    nc -vz <your-public-ip> 3333
    ```
    Expected: refused or timeout. **If this connects, STOP** — there is a
    public stratum port open before any server has been hired for a real
    regional edge, which defeats the entire point of pre-launch testing
    over Tailscale.

12. **This section.** `docs/interim-pool/RUNBOOK.md` §8b (this section) is
    the runbook update; it ships in the same commit as the tunnel config
    rewrite in step 2.

After all of the above: `npm test && npm run lint && npm run test:db` (with
`./deploy/pg-test.sh` running first, so `test:db` doesn't silently skip)
must pass, and `LAUNCH_STATE`/`SUPPORT_URL` must be real values — not the
placeholders above — before inviting public miners.

## 9. Global community deployment (multi-region)

The community is global, so run **full regional edges on VPSes**, not just
proxies: each region gets its own `pool-edge` + CKB node on the same VPS
(low-latency tip→notify path per spec 02 §1), publishing to the central
NATS bus over mTLS. Miners in each region use the explicit region hostname;
the operator's home IP is never involved.

Endpoint matrix (explicit hostnames, never removed — spec 06 §3):

| Region | Hostname | Deployment |
|---|---|---|
| AU | `au.wyltekpool.com:3333` | home edge + local node (this host), optionally behind a VPS proxy for IP hiding |
| EU | `eu.wyltekpool.com:3333` | VPS edge + CKB node (`deploy/edges/eu-frankfurt-01.json`) |
| US | `us.wyltekpool.com:3333` | VPS edge + CKB node (`deploy/edges/us-virginia-01.json`) |
| Asia | `asia.wyltekpool.com:3333` | VPS edge + CKB node (`deploy/edges/asia-singapore-01.json`) |

Per-VPS setup:
1. Full CKB node (RPC bound to 127.0.0.1 — never public).
2. `pool-edge` via the systemd unit or compose; the region config assumes
   the node is on the VPS (`node.host: 127.0.0.1`).
3. mTLS NATS client cert for the region (`deploy/gen-nats-tls.sh` +
   `nats-server.conf` authorization entries — certs for eu/us already
   generated; asia needs an entry added).
4. GeoDNS: optional later, when several VPS edges exist. Never remove the
   explicit hostnames (ASIC DNS caching varies).

For the AU region specifically, the operator's home edge stays local to
the K7; if its IP should stay private, put a region VPS proxy in front
(§8) with `proxyProtocol` enabled.

## 10b. Domain setup (for mining endpoints)

Any registrar works (Namecheap, Porkbun, Cloudflare Registrar — at-cost).
Steps:

1. Buy the domain (`.com`/`.xyz`/`.net` — TLD irrelevant to miners).
2. Create a **free Cloudflare account** and add the domain; point the
   registrar's name servers to the two Cloudflare NS addresses (the CF
   onboarding wizard shows the exact values; propagation ~10 min).
3. Create these records (Cloudflare → DNS):

| Type | Name | Value | Proxy |
|---|---|---|---|
| A | `au.wyltekpool.com` | home IP (or AU VPS IP) | DNS only (grey) |
| A | `eu.wyltekpool.com` | EU edge IP | DNS only |
| A | `us.wyltekpool.com` | US edge IP | DNS only |
| A | `asia.wyltekpool.com` | Asia edge IP | DNS only |
| A | `wyltekpool.com` | dashboard/API host | Proxied (orange, optional) |

   **Gotcha:** the free Cloudflare plan proxies HTTP only. Stratum is raw
   TCP on :3333 — mining records must stay DNS-only (grey cloud). IP
   hiding for stratum = the VPS proxy (§8) or Spectrum (paid).
4. Miners then use `stratum+tcp://<region>.wyltekpool.com:3333`.
5. Consider DNSSEC later (Cloudflare supports it; ASICs don't care, it
   protects the records).

## 10. Community-run edges (the intended model)

Other community members run edges + local CKB nodes on their own hardware;
the operator does not need VPSes per region. The interim trust model stays
operator-custodied: **central accounting is the single monetary authority**
and community edges are treated as untrusted publishers — they carry no
keys, see no balances, and can only append shares/blocks to their own
subject namespace.

Onboarding a community edge (operator side):
1. Operator assigns an `edge_id` (e.g. `br-saopaulo-01`) and issues the
   mTLS credential: `deploy/gen-nats-tls.sh new-edge <edge-id>`.
2. Add the matching `nats-server.conf` user entry (template in the file) —
   publish scope is exactly `pool.v1.edge.<edge-id>.>` plus the stream
   append/INFO subjects. Reload NATS (no restart needed for user config? —
   restart is safest).
3. Record the edge in the endpoint matrix (§9) and the operator console.

Edge operator side (runbook given to them):
1. A synced CKB full node — RPC on 127.0.0.1 only, never public.
2. The edge from a pinned release:
   `git clone <repo> && git checkout <tag> && npm ci && npm test`.
3. `deploy/edges/<region>.json` (region template) with their edge_id,
   node host, and their mTLS cert paths.
4. Run via systemd (`deploy/systemd/pool-edge@.service`) or docker.
5. Only port 3333 is public; stats/metrics stay on 127.0.0.1.

Trust notes for community edges:
- The edge cannot read other edges' shares, the stream, or consumers
  (server-enforced subject permissions — verified by the mTLS test).
- The shared stream is created centrally (`deploy/bootstrap-stream.sh`);
  edges cannot create/delete/modify it.
- Central accounting validates structure/uniqueness; the share events keep
  full PoW material (pow_hash, nonce, hash) so central revalidation
  (sampled or full Eaglesong) can be enabled without protocol change —
  recommended before adding many community edges.
- An edge being compromised can only misreport ITS OWN shares (at most —
  shares it fabricated would fail revalidation) and cannot touch funds.

## 11. Region checklist (adding a region)

1. CKB node synced, RPC bound to private interface only.
2. NTP/chrony enabled (ordering depends on clock skew limits).
3. Edge config `deploy/edges/<region>.json`; systemd unit instance.
4. NATS client cert `edge-<region>` added to `gen-nats-tls.sh` + server
   authorization block (publish scoped to `pool.v1.edge.<id>.>`).
5. Explicit region hostname (`<region>.wyltekpool.com:3333`), backup endpoint
   documented in the UI (spec 06 §3).
6. Prometheus scrape job + alert rules for the new edge.
7. Firewall: stratum port public, node RPC + stats port private.
