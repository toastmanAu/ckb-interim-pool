# Public Website (wyltekpool.com) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a public website at `wyltekpool.com` that lets miners learn how to connect, verify the pool is paying, and look up their own stats — with the read-only API safely exposed for the first time.

**Architecture:** A static multi-page site on Cloudflare Pages calls a Cloudflare Worker at `api.wyltekpool.com`. The Worker is the sole public face: it applies CORS, a route allowlist, per-IP rate limiting and a 60s cache, then forwards cache misses to the existing Node API over a `cloudflared` tunnel. The origin API gains two endpoints, three defect fixes, and stops binding `0.0.0.0`.

**Tech Stack:** Node 20 (CommonJS origin, ESM site assets), `node --test`, PostgreSQL, Cloudflare Pages + Workers, `cloudflared`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-08-24-public-site-design.md`

## Global Constraints

Every task's requirements implicitly include this section.

- **Zero new dependencies.** The repo has 5 runtime deps and **zero** `devDependencies`. Do not add vitest, Miniflare, a bundler, or a CSS framework. If a task seems to need one, the task is wrong — stop and ask.
- **Tests run under `node --test` only.** No other runner.
- **Node >= 20** (`package.json` `engines`).
- **No build step for the site.** Files in `site/` are served exactly as written.
- **No hardcoded policy numbers.** Fee, minimum payout, PPLNS window and maturity render at runtime from `GET /api/v1/policy`. No HTML file may contain a literal fee percentage or payout threshold.
- **Address truncation happens at the origin only.** The `/payouts` and `/miners/top` SQL must never select a full `payout_address`. Never truncate in the Worker or in browser JavaScript.
- **Money is integer shannons.** Never parse a monetary value into a float for arithmetic. Display-only conversion to CKB is fine.
- **DB tests must use `destructiveDbUrl()`** from `test/tools/test-db.js`. On 2026-08-15 a `test:db` run without it truncated the live database, destroying 688 share events and two mainnet blocks (recovered only via the edge spool WAL). Never hardcode a connection string in a test.
- **The rate limiter must not require a paid Cloudflare plan.**
- **Do not change** stratum, accounting, PPLNS, or payout behaviour. This plan touches the read path and the public surface only.
- **Do not change the behaviour of `src/api/dashboard.html`.** It is the operator tool and must keep working.

## File Structure

| Path | Responsibility |
|---|---|
| `src/api/truncate.js` | **Create.** Pure address truncation. No I/O. |
| `src/api/api-server.js` | **Modify.** Fix `round_work`; add `/payouts` and `/miners/top`. |
| `src/api/main.js` | **Modify.** Configurable bind address. |
| `site/assets/format.js` | **Create.** Display helpers extracted from `dashboard.html` (ESM). |
| `site/assets/api.js` | **Create.** Fetch wrapper: base URL, errors, graceful degradation. |
| `site/assets/config.js` | **Create.** `LAUNCH_STATE`, API base, support URL. |
| `site/assets/site.css` | **Create.** All site styling. |
| `site/index.html` | **Create.** Landing. |
| `site/start.html` | **Create.** Getting started (the critical page). |
| `site/stats.html` | **Create.** Pool, network, edges, blocks, top miners, payments. |
| `site/miner.html` | **Create.** Per-address lookup. |
| `site/faq.html` | **Create.** PPLNS, fee, payouts, maturity. |
| `site/terms.html` | **Create.** ToS + custodial risk disclosure. |
| `worker/lib/decide.js` | **Create.** Pure decision logic: allowlist, cache key, TTL, rate-limit verdict. |
| `worker/index.js` | **Create.** Thin Cloudflare glue over `decide.js`. |
| `worker/wrangler.toml` | **Create.** Worker config and route. |
| `test/truncate.test.js` | **Create.** Unit tests for truncation. |
| `test/format.test.mjs` | **Create.** Unit tests for site display helpers. |
| `test/worker-decide.test.mjs` | **Create.** Unit tests for Worker decision logic. |
| `test/public-feeds.integration.test.js` | **Create.** DB tests for the two new endpoints + `round_work`. |
| `deploy/proxy/cloudflared.yml` | **Modify.** Real ingress for site and API. |
| `docs/interim-pool/RUNBOOK.md` | **Modify.** Deployment and tester-access sections. |

**Why `site/assets/*.js` is ESM while `src/**` stays CommonJS:** browsers load the site assets directly with `<script type="module">` — no build step, so they cannot be CommonJS. The repo's Node code stays CommonJS as-is. Tests bridge the two with `await import()`, which Node 20 supports from a CommonJS test file. This is why `test/format.test.mjs` carries the `.mjs` extension and its siblings do not.

---

### Task 1: Address truncation helper

Truncation is the control that makes the public feeds safe to publish. It ships first because Tasks 4 and 5 depend on it.

**Files:**
- Create: `src/api/truncate.js`
- Test: `test/truncate.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces: `truncateAddress(addr: string) -> string`. Returns `''` for null/undefined/empty. Returns the input unchanged if it is too short to truncate meaningfully. Otherwise returns `first6 + '…' + last6` using U+2026 HORIZONTAL ELLIPSIS.

**Design note — why 6 and 6, not the spec's illustrative `ckb1qy...4f8x`:** every CKB address begins `ckb1q`, so the leading characters carry almost no information; they exist for human recognisability only. The trailing characters are what distinguish miners. Four trailing base32 characters is about 20 bits, so a pool with roughly a thousand miners would start showing collisions between distinct miners on the leaderboard by the birthday bound. Six gives about 30 bits, which keeps collisions negligible at any plausible pool size. The design doc's `ckb1qy...4f8x` was an illustrative sketch, not a contract.

- [ ] **Step 1: Write the failing test**

Create `test/truncate.test.js`:

```javascript
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { truncateAddress } = require('../src/api/truncate.js');

const ADDR = 'ckb1qyqt8xaupvm8837nv3gtc9x0ekkj64vud3jqfwyw5v';

test('truncateAddress: keeps 6 leading and 6 trailing characters', () => {
  assert.strictEqual(truncateAddress(ADDR), 'ckb1qy…fwyw5v');
});

test('truncateAddress: never returns the full address', () => {
  const out = truncateAddress(ADDR);
  assert.ok(out.length < ADDR.length, 'truncated output must be shorter');
  assert.ok(!out.includes(ADDR.slice(6, -6)), 'must not leak the middle');
});

test('truncateAddress: handles empty and nullish input', () => {
  assert.strictEqual(truncateAddress(''), '');
  assert.strictEqual(truncateAddress(null), '');
  assert.strictEqual(truncateAddress(undefined), '');
});

test('truncateAddress: leaves short strings that cannot be truncated', () => {
  // 12 chars or fewer would gain nothing from a 6+6 split
  assert.strictEqual(truncateAddress('ckb1qyqt8xau'), 'ckb1qyqt8xau');
});

test('truncateAddress: coerces non-string input rather than throwing', () => {
  assert.strictEqual(truncateAddress(12345), '12345');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/truncate.test.js`
Expected: FAIL — `Cannot find module '../src/api/truncate.js'`

- [ ] **Step 3: Write minimal implementation**

Create `src/api/truncate.js`:

```javascript
'use strict';
/**
 * truncate.js — public-feed address truncation.
 *
 * Applied at the ORIGIN, never in the proxy or the browser: the pool-wide
 * feeds must not be able to leak a complete customer address list even if the
 * Worker in front of them is bypassed or misconfigured.
 *
 * 6 leading + 6 trailing characters. Every CKB address starts `ckb1q`, so the
 * leading characters are for human recognisability only; the trailing six
 * (~30 bits of base32) are what keep distinct miners distinguishable on a
 * leaderboard without collisions.
 */

const KEEP_LEADING = 6;
const KEEP_TRAILING = 6;
const ELLIPSIS = '…';

function truncateAddress(addr) {
  if (addr === null || addr === undefined) return '';
  const s = String(addr);
  if (s.length <= KEEP_LEADING + KEEP_TRAILING) return s;
  return s.slice(0, KEEP_LEADING) + ELLIPSIS + s.slice(-KEEP_TRAILING);
}

module.exports = { truncateAddress, KEEP_LEADING, KEEP_TRAILING };
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/truncate.test.js`
Expected: PASS — 5 tests.

- [ ] **Step 5: Register in the lint and test scripts**

In `package.json`, append to the `test` script's file list: ` test/truncate.test.js`
In `package.json`, append to the `lint` script: ` && node --check src/api/truncate.js`

- [ ] **Step 6: Run the full unit suite and lint**

Run: `npm test && npm run lint`
Expected: PASS, no regressions.

- [ ] **Step 7: Commit**

```bash
git add src/api/truncate.js test/truncate.test.js package.json
git commit -m "feat(api): origin-side address truncation for public feeds"
```

---

### Task 2: Bound the round_work full-table aggregate

`api-server.js:41` runs `SELECT sum(work_units) FROM share_events` with no time predicate — a full scan of the highest-volume table, on the most-requested endpoint, uncached. This is a defect today, not only under public load, and it contends with the PPLNS traversal that decides real payouts.

**Files:**
- Modify: `src/api/api-server.js:41`
- Test: `test/public-feeds.integration.test.js` (create)

**Interfaces:**
- Consumes: `createApiServer({ db, policy, nodeRpc, logger })` from `src/api/api-server.js` (existing).
- Produces: `GET /api/v1/pool` gains a `round_window_hours: number` field alongside the existing `round_work`. Later tasks render it.

**Behaviour:** round work is the work accumulated since the last block was found, which is what "round" means in a PPLNS pool. Where no block has ever been found, fall back to a bounded 24-hour window rather than scanning all history.

- [ ] **Step 1: Write the failing test**

Create `test/public-feeds.integration.test.js`:

```javascript
'use strict';
/**
 * public-feeds.integration.test.js — public feed endpoints against PostgreSQL.
 */
const test = require('node:test');
const assert = require('node:assert');
const { execSync } = require('node:child_process');
const path = require('node:path');

const { createDb } = require('../src/accounting/db.js');
const { createApiServer } = require('../src/api/api-server.js');
const { uuidv7 } = require('../src/common/ids.js');
const { destructiveDbUrl } = require('./tools/test-db.js');

const DB_URL = destructiveDbUrl();   // refuses to point at the live database
const MIGRATIONS = path.join(__dirname, '..', 'db', 'migrations');

let dbReady = false;
try {
  execSync(`docker exec pool-pg-test pg_isready -U pool >/dev/null 2>&1`);
  dbReady = true;
} catch { dbReady = false; }

const EDGE = 'test-edge-feeds';
const BOOT = 'aabbccdd00112233445566778899eef0';
const POLICY = { feeBps: 100, pplnsWindow: '2.0', minimumPayoutShannons: '100000000000' };

async function seedShare(db, { minerId, workerId, seq, secsAgo, work }) {
  await db.query(
    `INSERT INTO share_events (id, edge_id, boot_id, edge_seq, session_id, miner_id, worker_id,
       job_id, template_work_id, work_units, assigned_target, pow_hash, nonce, hash, accepted_at, is_block_candidate)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'0x1',$9,'q','${'ab'.repeat(32)}',$10,'${'0x' + 'ef'.repeat(32)}',
             now() - make_interval(secs => $11), false)`,
    [uuidv7(), EDGE, BOOT, seq, uuidv7(), minerId, workerId, `j${seq}`, String(work),
     `0x${seq.toString(16).padStart(32, '0')}`, secsAgo],
  );
}

test('round_work is bounded, not a full-table scan', { timeout: 60000, skip: !dbReady }, async t => {
  const db = createDb(DB_URL);
  t.after(() => db.close());
  await db.migrate(MIGRATIONS);
  await db.query('TRUNCATE share_events, blocks, miners, workers, sessions, ledger_entries, ingested_events, edges, edge_boots, payout_batches, payout_items CASCADE');

  const m = (await db.query(`INSERT INTO miners (payout_address, network) VALUES ($1,'ckb') RETURNING id`,
    ['ckb1qyqt8xaupvm8837nv3gtc9x0ekkj64vud3jqfwyw5v'])).rows[0];
  const w = (await db.query(`INSERT INTO workers (miner_id, worker_name) VALUES ($1,'k7-01') RETURNING id`, [m.id])).rows[0];
  await db.query(`INSERT INTO edges (id, region, status) VALUES ($1,'test','active')`, [EDGE]);

  // A block found one hour ago closes the previous round.
  await db.query(
    `INSERT INTO blocks (id, edge_id, boot_id, job_id, nonce, height, state, reward_shannons, found_at)
     VALUES ($1,$2,$3,'j0','${'0x' + 'aa'.repeat(16)}',100,'MATURE','110000000000', now() - interval '1 hour')`,
    [uuidv7(), EDGE, BOOT],
  );
  // Ancient work (before the block) must NOT count toward the current round.
  await seedShare(db, { minerId: m.id, workerId: w.id, seq: 1, secsAgo: 7200, work: 9_000_000 });
  // Work since the block MUST count.
  await seedShare(db, { minerId: m.id, workerId: w.id, seq: 2, secsAgo: 600, work: 4_000_000 });

  const api = createApiServer({ db, policy: POLICY, logger: { log: () => {} } });
  const server = api.server.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const pool = await fetch(base + '/api/v1/pool').then(r => r.json());

  assert.strictEqual(pool.round_work, '4000000',
    'round work counts only shares accepted since the last block was found');
  assert.ok('round_window_hours' in pool, 'pool exposes the round window it used');
});
```

- [ ] **Step 2: Run test to verify it fails**

First ensure the CI database container is up: `./deploy/pg-test.sh`
Run: `node --test test/public-feeds.integration.test.js`
Expected: FAIL — `round_work` is `'13000000'` (both shares summed), because the query has no time bound.

If the test reports as skipped, the Postgres test container is not running — start it before continuing, since a skipped test proves nothing.

- [ ] **Step 3: Write minimal implementation**

In `src/api/api-server.js`, replace the `round` query in the `Promise.all` at line 41:

```javascript
        db.query(`SELECT COALESCE(sum(work_units),0)::text w FROM share_events`),
```

with a bounded query anchored to the last block found:

```javascript
        db.query(
          `SELECT COALESCE(sum(work_units),0)::text w FROM share_events
           WHERE accepted_at > GREATEST(
             COALESCE((SELECT max(found_at) FROM blocks), now() - interval '24 hours'),
             now() - interval '24 hours')`,
        ),
```

Then in the same handler's response object, add the window field next to `round_work`:

```javascript
        round_work: round.rows[0].w,
        round_window_hours: 24,
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/public-feeds.integration.test.js`
Expected: PASS.

- [ ] **Step 5: Verify no regression in the existing API suite**

Run: `node --test test/api.integration.test.js`
Expected: PASS — the existing assertions do not check `round_work`, so they must be unaffected.

- [ ] **Step 6: Add a statement timeout to the public API's connections**

A bounded query can still pile up under load. A statement timeout caps how long
any single public read can hold a connection that the accounting path also needs.

`createDb` is shared with the accounting and wallet services, which run long
analytical queries legitimately, so the timeout must be opt-in per caller rather
than global. In `src/accounting/db.js`, change the signature:

```javascript
function createDb(connectionString) {
  const pool = new Pool({ connectionString, max: 10 });
```

to:

```javascript
function createDb(connectionString, opts = {}) {
  // statementTimeoutMs is opt-in: the accounting and wallet services run long
  // analytical queries legitimately and must not inherit an API-shaped limit.
  const pool = new Pool({
    connectionString,
    max: 10,
    ...(opts.statementTimeoutMs ? { statement_timeout: opts.statementTimeoutMs } : {}),
  });
```

Then in `src/api/main.js`, pass it at the one call site that faces the public:

```javascript
  const db = createDb(process.env.POOL_DB_URL || 'postgres://pool:pooltest@127.0.0.1:5433/pooltest',
    { statementTimeoutMs: parseInt(process.env.POOL_API_STATEMENT_TIMEOUT_MS || '5000', 10) });
```

- [ ] **Step 7: Verify the timeout is applied and scoped**

```bash
node -e "
const { createDb } = require('./src/accounting/db.js');
const a = createDb('postgres://pool:pooltest@127.0.0.1:5433/pooltest_ci', { statementTimeoutMs: 5000 });
const b = createDb('postgres://pool:pooltest@127.0.0.1:5433/pooltest_ci');
console.log('api pool timeout:', a.pool.options.statement_timeout);
console.log('default pool timeout:', b.pool.options.statement_timeout);
a.close(); b.close();
"
```

Expected: `api pool timeout: 5000` and `default pool timeout: undefined`. If the
second prints 5000, the timeout leaked to every service — accounting and wallet
would start failing on long queries. Fix before continuing.

- [ ] **Step 8: Confirm the accounting suites still pass**

Run: `node --test test/accounting.integration.test.js test/allocator.test.js`
Expected: PASS — `createDb`'s signature change must be backward compatible.

- [ ] **Step 9: Register the new suite**

In `package.json`, append to the `test:db` script's file list: ` test/public-feeds.integration.test.js`

- [ ] **Step 10: Commit**

```bash
git add src/api/api-server.js src/api/main.js src/accounting/db.js test/public-feeds.integration.test.js package.json
git commit -m "fix(api): bound round_work to the current round

sum(work_units) over the whole share_events table was a full scan on the
most-requested endpoint, contending with the PPLNS traversal that decides
payouts. Anchor it to the last block found, capped at 24h."
```

---

### Task 3: Configurable bind address

`main.js:23` hardcodes `0.0.0.0`. `cloudflared` connects to loopback, so the public path needs no wide bind. Operator dashboard access goes over Tailscale via `tailscale serve`, not by widening this.

**Files:**
- Modify: `src/api/main.js:23`
- Test: `test/api-bind.test.js` (create)

**Depends on Task 2.** This task rewrites `src/api/main.js` in full, and Task 2
added a `statementTimeoutMs` argument to its `createDb` call. The replacement
below already carries that argument — if you are executing tasks out of order,
diff against the current file before pasting rather than overwriting blind.

**Interfaces:**
- Consumes: nothing.
- Produces: `resolveBind(env: object) -> string` exported from `src/api/main.js`, returning `env.POOL_API_BIND` when set and non-empty, else `'127.0.0.1'`.

- [ ] **Step 1: Write the failing test**

Create `test/api-bind.test.js`:

```javascript
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { resolveBind } = require('../src/api/main.js');

test('resolveBind: defaults to loopback, not 0.0.0.0', () => {
  assert.strictEqual(resolveBind({}), '127.0.0.1');
});

test('resolveBind: honours an explicit bind address', () => {
  assert.strictEqual(resolveBind({ POOL_API_BIND: '10.0.0.2' }), '10.0.0.2');
});

test('resolveBind: treats an empty value as unset', () => {
  assert.strictEqual(resolveBind({ POOL_API_BIND: '' }), '127.0.0.1');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/api-bind.test.js`
Expected: FAIL — `resolveBind is not a function` (`main.js` currently exports nothing).

- [ ] **Step 3: Write minimal implementation**

`src/api/main.js` currently runs its IIFE on import, which would make it untestable. Restructure so the entry point only runs when executed directly. Replace the whole file with:

```javascript
#!/usr/bin/env node
'use strict';
/**
 * api-main.js — public API + dashboard entry point.
 *
 *   POOL_DB_URL=postgres://... POOL_API_PORT=8080 node src/api/main.js
 *
 * Read-only; never on the mining/accounting critical path.
 *
 * Binds loopback by default: `cloudflared` reaches it over loopback, and
 * operator access goes over Tailscale via `tailscale serve`. Widening this
 * puts the accounting database's read path on the public internet.
 */

const { createDb } = require('../accounting/db.js');
const { createApiServer } = require('./api-server.js');

/** Bind address for the public API. Loopback unless explicitly overridden. */
function resolveBind(env) {
  const v = (env && env.POOL_API_BIND) || '';
  return v !== '' ? v : '127.0.0.1';
}

async function main() {
  // statementTimeoutMs is opt-in per caller (added in Task 2) so the accounting
  // and wallet services keep their unbounded analytical queries.
  const db = createDb(process.env.POOL_DB_URL || 'postgres://pool:pooltest@127.0.0.1:5433/pooltest',
    { statementTimeoutMs: parseInt(process.env.POOL_API_STATEMENT_TIMEOUT_MS || '5000', 10) });
  const port = parseInt(process.env.POOL_API_PORT || '8080', 10);
  const bind = resolveBind(process.env);
  const policy = {
    feeBps: parseInt(process.env.POOL_FEE_BPS || '100', 10),
    pplnsWindow: process.env.POOL_PPLNS_WINDOW || '2.0',
    minimumPayoutShannons: process.env.POOL_MIN_PAYOUT_SHANNONS || '100000000000',
  };
  const api = createApiServer({ db, policy, logger: console });
  api.server.listen(port, bind, () => {
    console.log(`[API] public API + dashboard on ${bind}:${port} (fee=${policy.feeBps}bps window=${policy.pplnsWindow})`);
  });
}

if (require.main === module) {
  main().catch(e => { console.error('[API] fatal:', e); process.exit(1); });
}

module.exports = { resolveBind, main };
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/api-bind.test.js`
Expected: PASS — 3 tests.

- [ ] **Step 5: Update the systemd unit**

In `deploy/systemd/pool-api.service`, add below the existing `Environment=POOL_API_PORT=8080` line:

```
Environment=POOL_API_BIND=127.0.0.1
```

- [ ] **Step 6: Register in the lint and test scripts**

In `package.json`, append to the `test` script's file list: ` test/api-bind.test.js`
In `package.json`, append to the `lint` script: ` && node --check src/api/main.js`

- [ ] **Step 7: Run the full unit suite**

Run: `npm test && npm run lint`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add src/api/main.js test/api-bind.test.js deploy/systemd/pool-api.service package.json
git commit -m "fix(api): bind loopback by default instead of 0.0.0.0"
```

---

### Task 4: Pool-wide payments feed

The main trust signal for a new custodial pool: anyone can see it is actually paying, and check the tx hashes on-chain.

**Files:**
- Modify: `src/api/api-server.js` (add route to the `routes` object; add route dispatch)
- Test: `test/public-feeds.integration.test.js` (extend)

**Interfaces:**
- Consumes: `truncateAddress` from `src/api/truncate.js` (Task 1).
- Produces: `GET /api/v1/payouts?limit=N` returning
  `{ payouts: Array<{ address_truncated: string, amount_shannons: string, tx_hash: string|null, confirmed_at: string, batch_state: string }> }`.
  `limit` defaults to 25, clamped to 1..100. Only batches in state `CONFIRMED` appear — an unconfirmed batch is not yet evidence of payment.

- [ ] **Step 1: Write the failing test**

Append to `test/public-feeds.integration.test.js`:

```javascript
test('GET /api/v1/payouts: confirmed batches only, addresses truncated', { timeout: 60000, skip: !dbReady }, async t => {
  const db = createDb(DB_URL);
  t.after(() => db.close());
  await db.migrate(MIGRATIONS);
  await db.query('TRUNCATE share_events, blocks, miners, workers, sessions, ledger_entries, ingested_events, edges, edge_boots, payout_batches, payout_items CASCADE');

  const PAID = 'ckb1qyqt8xaupvm8837nv3gtc9x0ekkj64vud3jqfwyw5v';
  const UNPAID = 'ckb1qyqf92cnl8dqk0z0dxrxlz4kkkkkkkkkkkqzzzzzz';
  const paid = (await db.query(`INSERT INTO miners (payout_address, network) VALUES ($1,'ckb') RETURNING id`, [PAID])).rows[0];
  const unpaid = (await db.query(`INSERT INTO miners (payout_address, network) VALUES ($1,'ckb') RETURNING id`, [UNPAID])).rows[0];

  const confirmed = uuidv7();
  await db.query(
    `INSERT INTO payout_batches (id, state, tx_hash, confirmed_at) VALUES ($1,'CONFIRMED',$2, now())`,
    [confirmed, '0x' + '11'.repeat(32)],
  );
  await db.query(`INSERT INTO payout_items (batch_id, miner_id, amount_shannons, state) VALUES ($1,$2,'120400000000','PAID')`,
    [confirmed, paid.id]);

  const pending = uuidv7();
  await db.query(`INSERT INTO payout_batches (id, state) VALUES ($1,'CREATED')`, [pending]);
  await db.query(`INSERT INTO payout_items (batch_id, miner_id, amount_shannons, state) VALUES ($1,$2,'999900000000','RESERVED')`,
    [pending, unpaid.id]);

  const api = createApiServer({ db, policy: POLICY, logger: { log: () => {} } });
  const server = api.server.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const { payouts } = await fetch(base + '/api/v1/payouts').then(r => r.json());
  assert.strictEqual(payouts.length, 1, 'only the CONFIRMED batch is public');
  assert.strictEqual(payouts[0].amount_shannons, '120400000000');
  assert.strictEqual(payouts[0].tx_hash, '0x' + '11'.repeat(32));
  assert.strictEqual(payouts[0].address_truncated, 'ckb1qy…fwyw5v');

  const body = JSON.stringify(payouts);
  assert.ok(!body.includes(PAID), 'full payout address must never appear in the feed');
  assert.ok(!body.includes(UNPAID), 'unconfirmed miner must not appear at all');

  const clamped = await fetch(base + '/api/v1/payouts?limit=9999').then(r => r.json());
  assert.ok(clamped.payouts.length <= 100, 'limit is clamped');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/public-feeds.integration.test.js`
Expected: FAIL — the `/api/v1/payouts` request returns `{"error":"not found"}`, so destructuring `payouts` yields `undefined`.

- [ ] **Step 3: Write minimal implementation**

In `src/api/api-server.js`, add the import beside the existing ledger import at the top:

```javascript
const { truncateAddress } = require('./truncate.js');
```

Add this handler to the `routes` object, after `'GET /api/v1/blocks'`:

```javascript
    async 'GET /api/v1/payouts'(req, res) {
      const limit = Math.min(Math.max(parseInt(req.query.limit || '25', 10) || 25, 1), 100);
      // Only CONFIRMED batches are public: an unconfirmed batch is not yet
      // evidence of payment, and publishing one would overstate what the pool
      // has actually settled on chain.
      const rows = (await db.query(
        `SELECT m.payout_address, pi.amount_shannons::text AS amount_shannons,
                pb.tx_hash, pb.confirmed_at, pb.state AS batch_state
         FROM payout_batches pb
         JOIN payout_items pi ON pi.batch_id = pb.id
         JOIN miners m ON m.id = pi.miner_id
         WHERE pb.state = 'CONFIRMED'
         ORDER BY pb.confirmed_at DESC NULLS LAST
         LIMIT $1`,
        [limit],
      )).rows;
      return json(res, 200, {
        payouts: rows.map(r => ({
          address_truncated: truncateAddress(r.payout_address),
          amount_shannons: r.amount_shannons,
          tx_hash: r.tx_hash,
          confirmed_at: r.confirmed_at,
          batch_state: r.batch_state,
        })),
      });
    },
```

The full `payout_address` is selected only to be truncated in the same expression and is never placed on the response object.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/public-feeds.integration.test.js`
Expected: PASS — both tests in the file.

- [ ] **Step 5: Commit**

```bash
git add src/api/api-server.js test/public-feeds.integration.test.js
git commit -m "feat(api): pool-wide payouts feed with truncated addresses"
```

---

### Task 5: Top miners feed

**Files:**
- Modify: `src/api/api-server.js`
- Test: `test/public-feeds.integration.test.js` (extend)

**Interfaces:**
- Consumes: `truncateAddress` from `src/api/truncate.js` (Task 1).
- Produces: `GET /api/v1/miners/top?limit=N` returning
  `{ miners: Array<{ address_truncated: string, work_1h: string, work_24h: string, workers: number }> }`,
  ordered by `work_1h` descending. `limit` defaults to 25, clamped to 1..50. Miners with no work in the last 24 hours are excluded.

**Routing note:** `api-server.js` dispatches `/api/v1/miners/...` by path segment. `top` is not an address, so it must be matched **before** the `:address` handler or it will be treated as a payout address and 404. Step 3 covers this.

- [ ] **Step 1: Write the failing test**

Append to `test/public-feeds.integration.test.js`:

```javascript
test('GET /api/v1/miners/top: ranked, truncated, excludes idle miners', { timeout: 60000, skip: !dbReady }, async t => {
  const db = createDb(DB_URL);
  t.after(() => db.close());
  await db.migrate(MIGRATIONS);
  await db.query('TRUNCATE share_events, blocks, miners, workers, sessions, ledger_entries, ingested_events, edges, edge_boots, payout_batches, payout_items CASCADE');
  await db.query(`INSERT INTO edges (id, region, status) VALUES ($1,'test','active')`, [EDGE]);

  const BIG = 'ckb1qyqt8xaupvm8837nv3gtc9x0ekkj64vud3jqfwyw5v';
  const SMALL = 'ckb1qyqf92cnl8dqk0z0dxrxlz4kkkkkkkkkkkqzzzzzz';
  const IDLE = 'ckb1qyqidle0000000000000000000000000000qaaaaa';

  const mk = async (addr, name) => {
    const m = (await db.query(`INSERT INTO miners (payout_address, network) VALUES ($1,'ckb') RETURNING id`, [addr])).rows[0];
    const w = (await db.query(`INSERT INTO workers (miner_id, worker_name) VALUES ($1,$2) RETURNING id`, [m.id, name])).rows[0];
    return { m, w };
  };
  const big = await mk(BIG, 'k7-01');
  const small = await mk(SMALL, 'k7-02');
  await mk(IDLE, 'k7-03');   // registered but no shares at all

  await seedShare(db, { minerId: big.m.id, workerId: big.w.id, seq: 1, secsAgo: 300, work: 8_000_000 });
  await seedShare(db, { minerId: small.m.id, workerId: small.w.id, seq: 2, secsAgo: 300, work: 2_000_000 });

  const api = createApiServer({ db, policy: POLICY, logger: { log: () => {} } });
  const server = api.server.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const { miners } = await fetch(base + '/api/v1/miners/top').then(r => r.json());
  assert.strictEqual(miners.length, 2, 'miners with no recent work are excluded');
  assert.strictEqual(miners[0].address_truncated, 'ckb1qy…fwyw5v', 'ranked by 1h work descending');
  assert.strictEqual(miners[0].work_1h, '8000000');
  assert.strictEqual(miners[0].workers, 1);

  const body = JSON.stringify(miners);
  for (const full of [BIG, SMALL, IDLE]) {
    assert.ok(!body.includes(full), `full address ${full} must never appear in the leaderboard`);
  }

  // `top` must not be mistaken for a payout address by the :address route.
  assert.ok(!('error' in await fetch(base + '/api/v1/miners/top').then(r => r.json())),
    '/miners/top routes to the leaderboard, not the address lookup');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/public-feeds.integration.test.js`
Expected: FAIL — `/api/v1/miners/top` is dispatched to the `:address` handler and returns `{"error":"unknown miner"}`, so `miners` is `undefined`.

- [ ] **Step 3: Write minimal implementation**

Add this handler to the `routes` object in `src/api/api-server.js`, immediately before `'GET /api/v1/miners/:address'`:

```javascript
    async 'GET /api/v1/miners/top'(req, res) {
      const limit = Math.min(Math.max(parseInt(req.query.limit || '25', 10) || 25, 1), 50);
      const rows = (await db.query(
        `SELECT m.payout_address,
                COALESCE(sum(s.work_units) FILTER (WHERE s.accepted_at > now() - interval '1 hour'),0)::text  AS work_1h,
                COALESCE(sum(s.work_units) FILTER (WHERE s.accepted_at > now() - interval '24 hours'),0)::text AS work_24h,
                count(DISTINCT s.worker_id)::int AS workers
         FROM miners m
         JOIN share_events s ON s.miner_id = m.id
         WHERE s.accepted_at > now() - interval '24 hours'
         GROUP BY m.id, m.payout_address
         ORDER BY 2 DESC
         LIMIT $1`,
        [limit],
      )).rows;
      return json(res, 200, {
        miners: rows.map(r => ({
          address_truncated: truncateAddress(r.payout_address),
          work_1h: r.work_1h,
          work_24h: r.work_24h,
          workers: r.workers,
        })),
      });
    },
```

Now fix dispatch. In the `handle` function, the miners branch currently reads:

```javascript
        handler = routes[rest.length === 2 ? 'GET /api/v1/miners/:address' : mkey];
```

`rest` is the path after `api/v1`, so `/api/v1/miners/top` gives `rest = ['miners','top']` and length 2 — colliding with the address route. Insert an explicit check immediately before that line:

```javascript
        if (rest.length === 2 && rest[1] === 'top') {
          handler = routes['GET /api/v1/miners/top'];
        } else {
          handler = routes[rest.length === 2 ? 'GET /api/v1/miners/:address' : mkey];
        }
```

`top` is not a valid CKB address (addresses are bech32 and always begin `ckb1`), so no real miner can be shadowed by this reservation.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/public-feeds.integration.test.js`
Expected: PASS — all three tests in the file.

- [ ] **Step 5: Verify no regression**

Run: `node --test test/api.integration.test.js && npm test && npm run lint`
Expected: PASS. In particular the existing `/api/v1/miners/:address` assertions must still pass.

- [ ] **Step 6: Commit**

```bash
git add src/api/api-server.js test/public-feeds.integration.test.js
git commit -m "feat(api): top miners leaderboard with truncated addresses"
```

---
### Task 6: Shared display helpers for the site

Extract the formatting helpers from `dashboard.html` so the site and the operator dashboard cannot drift apart on how a hashrate or a CKB amount renders.

**Files:**
- Create: `site/assets/format.js` (ESM)
- Test: `test/format.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces, all named ESM exports:
  - `esc(s) -> string` — HTML-escapes `& < > " '`; nullish becomes `''`.
  - `ckb(shannons) -> string` — shannons (string or bigint) to a 2-decimal CKB string.
  - `hashrate(workPerSecond) -> string` — scaled unit string, e.g. `'1.50 TH/s'`.
  - `ts(iso) -> string` — locale datetime, or `'—'` when nullish.
  - `stateClass(s) -> 'ok'|'bad'|'pending'`
  - `stateBadge(s) -> string` — an HTML span, already escaped.

**Note:** `dashboard.html` keeps its own inline copies. Do not modify it — it is the operator tool and is explicitly out of scope. This task creates the site's copy; the two are reconciled only if a future task consolidates them.

- [ ] **Step 1: Write the failing test**

Create `test/format.test.mjs`:

```javascript
import test from 'node:test';
import assert from 'node:assert';
import { esc, ckb, hashrate, ts, stateClass, stateBadge } from '../site/assets/format.js';

test('esc: escapes every HTML-significant character', () => {
  assert.strictEqual(esc(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  assert.strictEqual(esc(null), '');
  assert.strictEqual(esc(undefined), '');
});

test('ckb: converts shannons to CKB with 2 decimals', () => {
  assert.strictEqual(ckb('100000000'), '1.00');
  assert.strictEqual(ckb('123456789012'), '1234.56');   // truncates, never rounds up
  assert.strictEqual(ckb(0), '0.00');
  assert.strictEqual(ckb(null), '0.00');
});

test('hashrate: scales to the right unit', () => {
  assert.strictEqual(hashrate(500), '500 H/s');
  assert.strictEqual(hashrate(1.5e3), '1.50 kH/s');
  assert.strictEqual(hashrate(1.5e6), '1.50 MH/s');
  assert.strictEqual(hashrate(1.5e9), '1.50 GH/s');
  assert.strictEqual(hashrate(1.5e12), '1.50 TH/s');
  assert.strictEqual(hashrate(1.5e15), '1.50 PH/s');
  assert.strictEqual(hashrate(0), '0 H/s');
  assert.strictEqual(hashrate(null), '0 H/s');
});

test('ts: renders an em dash for missing timestamps', () => {
  assert.strictEqual(ts(null), '—');
  assert.strictEqual(ts(''), '—');
  assert.ok(ts('2026-08-24T00:00:00Z').length > 0);
});

test('stateClass: maps pool states to display classes', () => {
  assert.strictEqual(stateClass('MATURE'), 'ok');
  assert.strictEqual(stateClass('CONFIRMED'), 'ok');
  assert.strictEqual(stateClass('active'), 'ok');
  assert.strictEqual(stateClass('ORPHANED'), 'bad');
  assert.strictEqual(stateClass('REJECTED'), 'bad');
  assert.strictEqual(stateClass('CREATED'), 'pending');
});

test('stateBadge: escapes the state it renders', () => {
  assert.strictEqual(stateBadge('<script>'), '<span class="state pending">&lt;script&gt;</span>');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/format.test.mjs`
Expected: FAIL — cannot resolve `../site/assets/format.js`.

- [ ] **Step 3: Write minimal implementation**

Create `site/assets/format.js`:

```javascript
/**
 * format.js — display helpers for the public site.
 *
 * ESM because the browser loads this directly with <script type="module">;
 * the site has no build step. Pure functions only, so `node --test` can
 * cover them without a DOM.
 */

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ESCAPES[c]);
}

/** Shannons (string | bigint | number) to a 2-decimal CKB display string. */
export function ckb(shannons) {
  const n = BigInt(shannons || 0);
  const whole = n / 100000000n;
  const frac = (n % 100000000n).toString().padStart(8, '0').slice(0, 2);
  return `${whole.toString()}.${frac}`;
}

const UNITS = [
  [1e15, 'PH/s'], [1e12, 'TH/s'], [1e9, 'GH/s'], [1e6, 'MH/s'], [1e3, 'kH/s'],
];

/** Work units per second to a scaled hashrate string. */
export function hashrate(workPerSecond) {
  const n = Number(workPerSecond || 0);
  for (const [scale, unit] of UNITS) {
    if (n >= scale) return `${(n / scale).toFixed(2)} ${unit}`;
  }
  return `${Math.round(n)} H/s`;
}

export function ts(iso) {
  return iso ? new Date(iso).toLocaleString() : '—';
}

export function stateClass(s) {
  if (/MATURE|CONFIRMED|SETTLED_TO_LEDGER|PAID|active/.test(s)) return 'ok';
  if (/ORPHANED|REJECTED|INVALID|FAILED|error/.test(s)) return 'bad';
  return 'pending';
}

export function stateBadge(s) {
  return `<span class="state ${stateClass(s)}">${esc(s)}</span>`;
}
```

Note `ckb()` uses BigInt arithmetic throughout rather than `Number(BigInt(s))/1e8`. Shannon amounts exceed `Number.MAX_SAFE_INTEGER` above about 90 million CKB, and the float path silently loses precision there. This is a display function, but a pool balance page showing a wrong number is a support ticket at best.

It also **truncates rather than rounds**: `123456789012` shannons displays as
`1234.56`, not `1234.57`. `dashboard.html`'s float version rounds up, which can
show a miner a balance marginally larger than they are owed. Truncation can only
ever understate by less than a hundredth of a CKB. All actual arithmetic remains
in integer shannons server-side, so this affects display only.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/format.test.mjs`
Expected: PASS — 6 tests.

- [ ] **Step 5: Register in the test script**

In `package.json`, append to the `test` script's file list: ` test/format.test.mjs`

- [ ] **Step 6: Commit**

```bash
git add site/assets/format.js test/format.test.mjs package.json
git commit -m "feat(site): shared display helpers with BigInt-safe CKB formatting"
```

---

### Task 7: Worker decision logic (pure module)

All of the Worker's judgement lives here so it can be tested with `node --test` and no Cloudflare runtime.

**Files:**
- Create: `worker/package.json` (marks `worker/` as ESM)
- Create: `worker/lib/decide.js` (ESM)
- Test: `test/worker-decide.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces, all ESM named exports:
  - `isAllowedPath(pathname) -> boolean`
  - `ttlFor(pathname) -> number` (seconds; `0` if not allowed)
  - `cacheKeyFor(urlString) -> string`
  - `bucketFor(pathname) -> 'miner' | 'feed'`
  - `rateVerdict(bucketState, now, limits) -> { allowed: boolean, retryAfter: number, state: object }`
  - `corsHeadersFor(origin, allowedOrigins) -> object`
  - `ALLOWED_ORIGINS: string[]`, `LIMITS: object`

- [ ] **Step 1: Write the failing test**

First create `worker/package.json` so Node and wrangler both treat this
directory as ESM (Cloudflare Workers require ESM, and the entry point in Task 8
uses `export default`):

```json
{
  "name": "wyltekpool-worker",
  "private": true,
  "type": "module"
}
```

Then create `test/worker-decide.test.mjs`:

```javascript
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/worker-decide.test.mjs`
Expected: FAIL — `Cannot find module '../worker/lib/decide.js'`.

- [ ] **Step 3: Write minimal implementation**

Create `worker/lib/decide.js`:

```javascript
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/worker-decide.test.mjs`
Expected: PASS — 11 tests.

- [ ] **Step 5: Prove the allowlist is load-bearing**

A denial test can pass for the wrong reason. Temporarily change `isAllowedPath` to `return true;` as its first line, re-run, and confirm the "denies everything else" test FAILS. Then restore it.

Run: `node --test test/worker-decide.test.mjs`
Expected: with the stub, FAIL on the denial test; after restoring, PASS.

- [ ] **Step 6: Register in the lint and test scripts**

In `package.json`, append to the `test` script's file list: ` test/worker-decide.test.mjs`
In `package.json`, append to the `lint` script: ` && node --check worker/lib/decide.js`

- [ ] **Step 7: Commit**

```bash
git add worker/package.json worker/lib/decide.js test/worker-decide.test.mjs package.json
git commit -m "feat(worker): pure decision module for allowlist, cache and rate limits"
```

---

### Task 8: Worker entry point

**Files:**
- Create: `worker/index.js`
- Create: `worker/wrangler.toml`

**Interfaces:**
- Consumes: everything exported by `worker/lib/decide.js` (Task 7).
- Produces: a deployed Worker serving `api.wyltekpool.com/*`.

**Note on the rate-limit store:** this uses Cloudflare's Workers KV free tier. KV is eventually consistent, so a determined attacker distributing requests across edge locations gets somewhat more than the nominal budget. That is acceptable — the cache, not the limiter, is the primary protection for the origin, and the limiter exists to stop casual scraping. Do not reach for Durable Objects to fix this; that violates the no-paid-plan constraint.

- [ ] **Step 1: Write the Worker entry**

Create `worker/index.js`:

```javascript
/**
 * index.js — public face of the pool API.
 *
 * Order: CORS -> allowlist -> rate limit -> cache -> origin.
 * All judgement lives in lib/decide.js so it can be unit tested; this file is
 * glue and I/O only.
 */
import {
  isAllowedPath, ttlFor, cacheKeyFor, bucketFor, rateVerdict, corsHeadersFor, LIMITS,
} from './lib/decide.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function deny(status, message, cors) {
  return new Response(JSON.stringify({ error: message }), {
    status, headers: { ...JSON_HEADERS, ...cors },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const cors = corsHeadersFor(origin, (env.ALLOWED_ORIGINS || '').split(',').filter(Boolean));

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return deny(405, 'method not allowed', cors);
    if (!isAllowedPath(url.pathname)) return deny(404, 'not found', cors);

    // ── rate limit ───────────────────────────────────────────────────────────
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const bucket = bucketFor(url.pathname);
    const rlKey = `rl:${bucket}:${ip}`;
    const prev = await env.RATE_LIMIT.get(rlKey, { type: 'json' });
    const verdict = rateVerdict(prev, Date.now(), LIMITS[bucket]);
    ctx.waitUntil(env.RATE_LIMIT.put(rlKey, JSON.stringify(verdict.state), { expirationTtl: 120 }));
    if (!verdict.allowed) {
      return new Response(JSON.stringify({ error: 'rate limited' }), {
        status: 429,
        headers: { ...JSON_HEADERS, ...cors, 'Retry-After': String(verdict.retryAfter) },
      });
    }

    // ── cache ────────────────────────────────────────────────────────────────
    const ttl = ttlFor(url.pathname);
    const cacheKey = new Request(cacheKeyFor(request.url), { method: 'GET' });
    const cache = caches.default;
    const hit = await cache.match(cacheKey);
    if (hit) {
      const r = new Response(hit.body, hit);
      for (const [k, v] of Object.entries(cors)) r.headers.set(k, v);
      r.headers.set('X-Cache', 'HIT');
      return r;
    }

    // ── origin ───────────────────────────────────────────────────────────────
    const originUrl = `${env.ORIGIN_BASE}${url.pathname}${url.search}`;
    let upstream;
    try {
      upstream = await fetch(originUrl, { method: 'GET', headers: { 'Accept': 'application/json' } });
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

    const body = await upstream.text();
    const cacheable = new Response(body, {
      headers: {
        ...JSON_HEADERS,
        'Cache-Control': `public, max-age=${ttl}, s-maxage=${ttl}, stale-while-revalidate=300`,
      },
    });
    ctx.waitUntil(cache.put(cacheKey, cacheable.clone()));

    const out = new Response(body, { headers: { ...JSON_HEADERS, ...cors, 'X-Cache': 'MISS' } });
    out.headers.set('Cache-Control', `public, max-age=${ttl}`);
    return out;
  },
};
```

The origin's `Cache-Control: no-store` is deliberately **not** forwarded. That header is correct for the operator dashboard reading live balances and wrong for the public edge; the Worker replaces it rather than honouring it.

- [ ] **Step 2: Write the Worker config**

Create `worker/wrangler.toml`:

```toml
name = "wyltekpool-api"
main = "index.js"
compatibility_date = "2026-08-24"

routes = [
  { pattern = "api.wyltekpool.com/*", zone_name = "wyltekpool.com" }
]

[vars]
ALLOWED_ORIGINS = "https://wyltekpool.com,https://www.wyltekpool.com"
# Hostname the cloudflared tunnel exposes the origin API on. Not a secret:
# the tunnel, not obscurity, is what keeps the origin private.
ORIGIN_BASE = "https://origin-api.wyltekpool.com"

[[kv_namespaces]]
binding = "RATE_LIMIT"
id = "REPLACE_WITH_KV_NAMESPACE_ID"
```

- [ ] **Step 3: Create the KV namespace and fill in its id**

Run: `npx wrangler kv namespace create RATE_LIMIT`
Copy the printed `id` into `worker/wrangler.toml`, replacing `REPLACE_WITH_KV_NAMESPACE_ID`.

Expected: wrangler prints a namespace id. If it prompts for login, run `npx wrangler login` first.

- [ ] **Step 4: Syntax-check the entry point**

Run: `node --check worker/index.js`
Expected: no output. (It uses ESM syntax; `node --check` parses it as a module because of the `export default`. If it errors on syntax, the file has a typo — the Cloudflare-only globals like `caches` are not resolved at check time and will not error.)

- [ ] **Step 5: Verify the decision tests still pass**

Run: `node --test test/worker-decide.test.mjs`
Expected: PASS — the entry point must not have changed `decide.js` behaviour.

- [ ] **Step 6: Commit**

```bash
git add worker/index.js worker/wrangler.toml
git commit -m "feat(worker): public API edge with cache, rate limit and CORS"
```

---
### Task 9: Site shell — config, API client, styling, landing page

**Files:**
- Create: `site/assets/config.js`, `site/assets/api.js`, `site/assets/site.css`, `site/index.html`
- Test: `test/site-pages.test.mjs`

**Interfaces:**
- Consumes: `site/assets/format.js` (Task 6); `GET /api/v1/pool` and `GET /api/v1/policy`.
- Produces:
  - `config.js` exports `API_BASE: string`, `LAUNCH_STATE: 'beta'|'public'`, `SUPPORT_URL: string`, `ENDPOINTS: Array<{region,host,port}>`.
  - `api.js` exports `get(path) -> Promise<object>` (throws on failure) and `fill(selector, loader)` which renders `'unavailable'` into the element instead of throwing when the API is down.
  - Every later page imports these three modules.

**The page-structure test introduced here is the enforcement mechanism for the "no hardcoded policy numbers" global constraint.** Later tasks append their page to its `PAGES` array.

- [ ] **Step 1: Write the failing test**

Create `test/site-pages.test.mjs`:

```javascript
import test from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SITE = join(dirname(fileURLToPath(import.meta.url)), '..', 'site');

// Later tasks append their page here as they are created.
const PAGES = ['index.html'];

const read = p => readFileSync(join(SITE, p), 'utf8');

test('every page has a title and the shared navigation', () => {
  for (const p of PAGES) {
    const html = read(p);
    assert.match(html, /<title>[^<]+<\/title>/, `${p} needs a title`);
    for (const target of ['index.html', 'start.html', 'stats.html', 'miner.html', 'faq.html']) {
      assert.ok(html.includes(`href="${target}"`), `${p} must link ${target} in the nav`);
    }
  }
});

test('no page hardcodes a policy number', () => {
  // Fee, minimum payout, PPLNS window and maturity all come from /api/v1/policy
  // at runtime. A pool advertising a fee it does not charge is indistinguishable
  // from fraud, and hardcoding is exactly how that happens.
  const FORBIDDEN = [
    /\b\d+(\.\d+)?\s*%\s*fee/i,
    /fee[^<]{0,20}\b\d+(\.\d+)?\s*%/i,
    /minimum payout[^<]{0,40}\d/i,
    /\b\d{3,}\s*CKB\b/,
  ];
  for (const p of PAGES) {
    const html = read(p);
    for (const re of FORBIDDEN) {
      assert.ok(!re.test(html), `${p} appears to hardcode a policy value matching ${re}`);
    }
  }
});

test('every page loads the shared config', () => {
  for (const p of PAGES) {
    const html = read(p);
    assert.ok(html.includes('assets/config.js') || html.includes('assets/api.js'),
      `${p} must use the shared modules rather than inlining a base URL`);
    assert.ok(!/https?:\/\/api\.wyltekpool\.com/.test(html),
      `${p} must take the API base from config.js, not hardcode it`);
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/site-pages.test.mjs`
Expected: FAIL — `ENOENT` on `site/index.html`.

- [ ] **Step 3: Create the config module**

Create `site/assets/config.js`:

```javascript
/**
 * config.js — deployment-specific values for the public site.
 *
 * LAUNCH_STATE gates whether stratum endpoints are presented as an open
 * invitation. While 'beta', the site can be live before regional servers
 * exist without implying the pool is accepting public miners.
 */

export const API_BASE = 'https://api.wyltekpool.com';

/** 'beta' = testers only. 'public' = open for mining. */
export const LAUNCH_STATE = 'beta';

/** Set during Task 13. Required before the site goes public. */
export const SUPPORT_URL = '';

export const ENDPOINTS = [
  { region: 'Australia',   host: 'au.wyltekpool.com',    port: 3333 },
  { region: 'Europe',      host: 'eu.wyltekpool.com',    port: 3333 },
  { region: 'US',          host: 'us.wyltekpool.com',    port: 3333 },
  { region: 'Asia',        host: 'asia.wyltekpool.com',  port: 3333 },
];
```

- [ ] **Step 4: Create the API client**

Create `site/assets/api.js`:

```javascript
/**
 * api.js — fetch wrapper for the public API.
 *
 * The site is hosted separately from the pool precisely so that it stays up
 * when the pool does not. `fill` therefore degrades a panel to 'unavailable'
 * rather than letting one failed request break the page.
 */
import { API_BASE } from './config.js';

export async function get(path) {
  const res = await fetch(API_BASE + path, { headers: { 'Accept': 'application/json' } });
  if (res.status === 429) throw new Error('Rate limited — please wait a moment.');
  if (!res.ok) throw new Error(`API returned ${res.status}`);
  return res.json();
}

/**
 * Render into `selector` using `loader`, showing a graceful message on failure.
 * `loader` returns an HTML string.
 */
export async function fill(selector, loader) {
  const el = document.querySelector(selector);
  if (!el) return;
  try {
    el.innerHTML = await loader();
  } catch (e) {
    el.innerHTML = `<div class="unavailable">${e.message === 'Failed to fetch'
      ? 'Pool data unavailable right now.' : e.message}</div>`;
  }
}

/** Shared page furniture: renders policy facts from the API, never hardcoded. */
export async function policyLine() {
  const p = await get('/api/v1/policy');
  const minCkb = (BigInt(p.minimum_payout_shannons) / 100000000n).toString();
  return `${p.model} · ${p.pplns_window}× network window · fee ${p.fee_bps / 100}% · `
       + `minimum payout ${minCkb} CKB · maturity ${p.maturity}`;
}
```

- [ ] **Step 5: Create the stylesheet**

Create `site/assets/site.css`. Reuse the operator dashboard's palette so the two surfaces look like one product:

```css
:root {
  --bg: hsl(220, 12%, 9%); --card: hsl(220, 12%, 13%); --card-2: hsl(220, 12%, 16%);
  --border: hsl(220, 10%, 22%); --text: hsl(220, 15%, 92%);
  --dim: rgba(255,255,255,0.6); --faint: rgba(255,255,255,0.4);
  --accent: hsl(140, 62%, 46%); --warn: hsl(40, 90%, 55%); --danger: hsl(0, 75%, 60%);
  --link: hsl(210, 80%, 64%); --radius: 8px;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text);
  font: 400 15px/1.65 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
a { color: var(--link); text-decoration: none; }
a:hover { text-decoration: underline; }
header { padding: 16px 24px; border-bottom: 1px solid var(--border);
  display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; }
.brand { font-size: 17px; font-weight: 600; letter-spacing: -0.01em; }
.brand span { color: var(--dim); font-weight: 400; }
nav { display: flex; gap: 18px; flex-wrap: wrap; }
nav a { color: var(--dim); font-size: 14px; font-weight: 500; }
nav a:hover, nav a[aria-current="page"] { color: var(--text); text-decoration: none; }
main { max-width: 1000px; margin: 0 auto; padding: 32px 24px 64px; }
h1 { font-size: 30px; letter-spacing: -0.02em; margin: 0 0 12px; }
h2 { font-size: 13px; font-weight: 600; color: var(--dim); letter-spacing: 0.06em;
  text-transform: uppercase; margin: 40px 0 12px; }
h3 { font-size: 16px; margin: 28px 0 8px; }
.lede { color: var(--dim); font-size: 17px; max-width: 62ch; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
.card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 16px; }
.card .label { color: var(--dim); font-size: 11px; font-weight: 500; letter-spacing: 0.07em; text-transform: uppercase; }
.card .value { font-size: 22px; font-weight: 600; margin-top: 4px; font-variant-numeric: tabular-nums; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th { text-align: left; color: var(--dim); font-weight: 500; font-size: 12px;
  text-transform: uppercase; letter-spacing: 0.05em; padding: 8px 12px; border-bottom: 1px solid var(--border); }
td { padding: 10px 12px; border-bottom: 1px solid var(--border); font-variant-numeric: tabular-nums; }
.mono, code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
pre { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 14px 16px; overflow-x: auto; font-size: 13px; }
code { background: var(--card-2); padding: 1px 5px; border-radius: 4px; font-size: 0.92em; }
pre code { background: none; padding: 0; }
.state { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid; }
.state.ok { color: var(--accent); border-color: var(--accent); }
.state.bad { color: var(--danger); border-color: var(--danger); }
.state.pending { color: var(--warn); border-color: var(--warn); }
.notice { border: 1px solid var(--warn); border-left-width: 3px; border-radius: var(--radius);
  padding: 14px 16px; margin: 24px 0; background: hsla(40, 90%, 55%, 0.06); }
.notice strong { color: var(--warn); }
.unavailable, .faint { color: var(--faint); font-size: 14px; }
.btn { display: inline-block; background: var(--accent); color: hsl(220,12%,9%); font-weight: 600;
  padding: 10px 20px; border-radius: var(--radius); margin-top: 20px; }
.btn:hover { text-decoration: none; opacity: 0.9; }
input[type=text] { background: var(--card); border: 1px solid var(--border); color: var(--text);
  border-radius: var(--radius); padding: 10px 12px; font-size: 14px; width: 100%; max-width: 560px; }
footer { border-top: 1px solid var(--border); padding: 24px; color: var(--faint); font-size: 13px; text-align: center; }
.overflow { overflow-x: auto; }
```

- [ ] **Step 6: Create the landing page**

Create `site/index.html`:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Wyltek Pool — CKB Mining Pool</title>
<link rel="stylesheet" href="assets/site.css">
</head>
<body>
<header>
  <div class="brand">wyltek<span>pool</span></div>
  <nav>
    <a href="index.html" aria-current="page">Home</a>
    <a href="start.html">Get Started</a>
    <a href="stats.html">Stats</a>
    <a href="miner.html">Your Stats</a>
    <a href="faq.html">FAQ</a>
  </nav>
</header>

<main>
  <h1>Nervos CKB mining pool</h1>
  <p class="lede">Difficulty-weighted PPLNS with regional low-latency edges.
     Point a rig at the nearest endpoint and get paid to your own CKB address.</p>
  <a class="btn" href="start.html">Start mining →</a>

  <div class="notice">
    <strong>Operator-custodied pool.</strong>
    Rewards are held by the pool operator between block maturity and payout.
    This is not a trust-minimised system — read the
    <a href="terms.html">terms and risk disclosure</a> before mining here.
  </div>

  <h2>Pool right now</h2>
  <div id="pool-cards" class="cards"><div class="unavailable">Loading…</div></div>
  <p id="policy" class="faint" style="margin-top:14px;">Loading policy…</p>

  <h2>Recent blocks</h2>
  <div class="overflow"><table>
    <thead><tr><th>Height</th><th>State</th><th>Reward</th><th>Found</th></tr></thead>
    <tbody id="blocks"><tr><td colspan="4" class="unavailable">Loading…</td></tr></tbody>
  </table></div>
</main>

<footer>wyltekpool.com · <a href="terms.html">Terms</a> · <a href="stats.html">Pool stats</a></footer>

<script type="module">
import { get, fill, policyLine } from './assets/api.js';
import { hashrate, ckb, ts, stateBadge, esc } from './assets/format.js';

fill('#pool-cards', async () => {
  const p = await get('/api/v1/pool');
  return [
    ['Hashrate 1h', hashrate(p.hashrate_1h)],
    ['Hashrate 24h', hashrate(p.hashrate_24h)],
    ['Active miners', p.active_miners],
    ['Active workers', p.active_workers],
    ['Last block', p.last_block ? '#' + esc(p.last_block.height ?? '—') : '—'],
  ].map(([l, v]) => `<div class="card"><div class="label">${l}</div><div class="value">${v}</div></div>`).join('');
});

fill('#policy', async () => esc(await policyLine()));

fill('#blocks', async () => {
  const { blocks } = await get('/api/v1/blocks?limit=10');
  if (!blocks.length) return '<tr><td colspan="4" class="unavailable">No blocks found yet.</td></tr>';
  return blocks.map(b => `<tr><td>${esc(b.height ?? '—')}</td><td>${stateBadge(b.state)}</td>`
    + `<td>${b.reward_shannons ? ckb(b.reward_shannons) + ' CKB' : '—'}</td><td>${esc(ts(b.found_at))}</td></tr>`).join('');
});
</script>
</body>
</html>
```

- [ ] **Step 7: Run test to verify it passes**

Run: `node --test test/site-pages.test.mjs`
Expected: PASS — 3 tests.

- [ ] **Step 8: Register in the test script**

In `package.json`, append to the `test` script's file list: ` test/site-pages.test.mjs`

- [ ] **Step 9: View it locally**

Run: `python3 -m http.server 8099 --directory site`
Open `http://127.0.0.1:8099/`. The panels will show "Pool data unavailable right now" because the Worker is not deployed yet — **that is the correct result** and demonstrates the graceful-degradation requirement. The page itself must render fully.

- [ ] **Step 10: Commit**

```bash
git add site/ test/site-pages.test.mjs package.json
git commit -m "feat(site): shell, API client and landing page"
```

---

### Task 10: Getting Started page

The most important page on the site. A miner who cannot connect in two minutes leaves.

**Files:**
- Create: `site/start.html`
- Modify: `test/site-pages.test.mjs` (add `'start.html'` to `PAGES`)

**Interfaces:**
- Consumes: `config.js` (`ENDPOINTS`, `LAUNCH_STATE`, `SUPPORT_URL`), `api.js` (`policyLine`).
- Produces: nothing consumed by later tasks.

- [ ] **Step 1: Add the page to the structural test**

In `test/site-pages.test.mjs`, change:

```javascript
const PAGES = ['index.html'];
```

to:

```javascript
const PAGES = ['index.html', 'start.html'];
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/site-pages.test.mjs`
Expected: FAIL — `ENOENT` on `site/start.html`.

- [ ] **Step 3: Create the page**

Create `site/start.html`:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Get Started — Wyltek Pool</title>
<link rel="stylesheet" href="assets/site.css">
</head>
<body>
<header>
  <div class="brand">wyltek<span>pool</span></div>
  <nav>
    <a href="index.html">Home</a>
    <a href="start.html" aria-current="page">Get Started</a>
    <a href="stats.html">Stats</a>
    <a href="miner.html">Your Stats</a>
    <a href="faq.html">FAQ</a>
  </nav>
</header>

<main>
  <h1>Get started</h1>
  <p class="lede">You need a CKB address and a miner. There is no signup and no account —
     your payout address <em>is</em> your identity on the pool.</p>

  <div id="beta-notice"></div>

  <h2>1 · Get a CKB address</h2>
  <p>Any CKB wallet works — Neuron, JoyID, or an exchange deposit address you control.
     Payouts go to this address directly. Double-check it: the pool pays what you give it,
     and a mistyped address cannot be recovered.</p>

  <h2>2 · Choose your endpoint</h2>
  <div class="overflow"><table>
    <thead><tr><th>Region</th><th>Stratum URL</th></tr></thead>
    <tbody id="endpoints"></tbody>
  </table></div>
  <p class="faint">Use the region closest to you. Lower latency means fewer stale shares.</p>

  <h2>3 · Configure your miner</h2>
  <p>Your username is your payout address, optionally followed by a dot and a worker name
     so you can tell your rigs apart on the stats page. The password is ignored.</p>
  <pre><code>Username:  &lt;YOUR_CKB_ADDRESS&gt;.&lt;WORKER_NAME&gt;
Password:  x</code></pre>
  <p>For example, a rig named <code>k7-01</code>:</p>
  <pre><code id="example-user">ckb1qyq…</code></pre>

  <h3>Goldshell / generic Stratum ASIC</h3>
  <pre><code>Pool URL:  stratum+tcp://<span id="ex-host">…</span>:<span id="ex-port">…</span>
Worker:    &lt;YOUR_CKB_ADDRESS&gt;.k7-01
Password:  x</code></pre>

  <h3>ckb-stratum-proxy / command-line miners</h3>
  <pre><code>-o stratum+tcp://<span id="ex-host2">…</span>:<span id="ex-port2">…</span> -u &lt;YOUR_CKB_ADDRESS&gt;.k7-01 -p x</code></pre>

  <h2>4 · Check it is working</h2>
  <p>Within a minute or two your worker appears on
     <a href="miner.html">your stats page</a>. Paste your payout address there —
     no login required. If nothing appears after five minutes, see the FAQ.</p>

  <h2>Difficulty</h2>
  <p>The pool sets your share difficulty automatically and adjusts it to your hashrate
     (vardiff). You do not need to configure it. A new rig may show an erratic hashrate
     for the first few minutes while difficulty settles — this is normal and does not
     cost you anything, because payment is weighted by the difficulty of each share.</p>

  <h2>Pool policy</h2>
  <p id="policy" class="faint">Loading policy…</p>

  <div class="notice">
    <strong>Before you point real hashrate here:</strong> this is an operator-custodied pool.
    Read the <a href="terms.html">terms and risk disclosure</a>.
  </div>
</main>

<footer>wyltekpool.com · <a href="terms.html">Terms</a> · <a href="faq.html">FAQ</a></footer>

<script type="module">
import { ENDPOINTS, LAUNCH_STATE, SUPPORT_URL } from './assets/config.js';
import { fill, policyLine } from './assets/api.js';
import { esc } from './assets/format.js';

const beta = LAUNCH_STATE !== 'public';

document.querySelector('#beta-notice').innerHTML = beta
  ? `<div class="notice"><strong>Private beta.</strong> The pool is running but not yet
     open to the public. Endpoints below are reachable by invited testers only
     ${SUPPORT_URL ? `— <a href="${esc(SUPPORT_URL)}">ask for access</a>` : ''}.</div>`
  : '';

document.querySelector('#endpoints').innerHTML = ENDPOINTS.map(e =>
  `<tr><td>${esc(e.region)}</td><td class="mono">stratum+tcp://${esc(e.host)}:${esc(e.port)}</td></tr>`
).join('');

const first = ENDPOINTS[0];
for (const id of ['ex-host', 'ex-host2']) document.querySelector('#' + id).textContent = first.host;
for (const id of ['ex-port', 'ex-port2']) document.querySelector('#' + id).textContent = String(first.port);
document.querySelector('#example-user').textContent =
  'ckb1qyqt8xaupvm8837nv3gtc9x0ekkj64vud3jqfwyw5v.k7-01';

fill('#policy', async () => esc(await policyLine()));
</script>
</body>
</html>
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/site-pages.test.mjs`
Expected: PASS.

- [ ] **Step 5: Check the beta gate actually gates**

Temporarily set `LAUNCH_STATE = 'public'` in `site/assets/config.js`, reload `http://127.0.0.1:8099/start.html`, and confirm the private-beta notice disappears. Set it back to `'beta'`.

Expected: the notice is present with `'beta'` and absent with `'public'`. A gate that renders identically either way is not a gate.

- [ ] **Step 6: Commit**

```bash
git add site/start.html test/site-pages.test.mjs
git commit -m "feat(site): getting started page with launch-state gating"
```

---

### Task 11: Pool stats page

**Files:**
- Create: `site/stats.html`
- Modify: `test/site-pages.test.mjs` (add `'stats.html'` to `PAGES`)

**Interfaces:**
- Consumes: `/api/v1/pool`, `/network`, `/edges`, `/blocks`, `/payouts`, `/miners/top` (Tasks 4 and 5).
- Produces: nothing consumed by later tasks.

- [ ] **Step 1: Add the page to the structural test**

In `test/site-pages.test.mjs`: `const PAGES = ['index.html', 'start.html', 'stats.html'];`

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/site-pages.test.mjs`
Expected: FAIL — `ENOENT` on `site/stats.html`.

- [ ] **Step 3: Create the page**

Create `site/stats.html`:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pool Stats — Wyltek Pool</title>
<link rel="stylesheet" href="assets/site.css">
</head>
<body>
<header>
  <div class="brand">wyltek<span>pool</span></div>
  <nav>
    <a href="index.html">Home</a>
    <a href="start.html">Get Started</a>
    <a href="stats.html" aria-current="page">Stats</a>
    <a href="miner.html">Your Stats</a>
    <a href="faq.html">FAQ</a>
  </nav>
</header>

<main>
  <h1>Pool stats</h1>
  <p class="faint">Updates roughly every minute.</p>

  <h2>Pool</h2>
  <div id="pool-cards" class="cards"><div class="unavailable">Loading…</div></div>

  <h2>Network</h2>
  <div id="network-cards" class="cards"><div class="unavailable">Loading…</div></div>

  <h2>Regions</h2>
  <div class="overflow"><table>
    <thead><tr><th>Edge</th><th>Region</th><th>Status</th><th>Last seen</th></tr></thead>
    <tbody id="edges"><tr><td colspan="4" class="unavailable">Loading…</td></tr></tbody>
  </table></div>

  <h2>Top miners (24h)</h2>
  <div class="overflow"><table>
    <thead><tr><th>#</th><th>Miner</th><th>Hashrate 1h</th><th>Hashrate 24h</th><th>Workers</th></tr></thead>
    <tbody id="top"><tr><td colspan="5" class="unavailable">Loading…</td></tr></tbody>
  </table></div>
  <p class="faint">Addresses are shortened. Look up your own full address on
     <a href="miner.html">your stats page</a>.</p>

  <h2>Recent payments</h2>
  <div class="overflow"><table>
    <thead><tr><th>Miner</th><th>Amount</th><th>Transaction</th><th>Confirmed</th></tr></thead>
    <tbody id="payouts"><tr><td colspan="4" class="unavailable">Loading…</td></tr></tbody>
  </table></div>

  <h2>Recent blocks</h2>
  <div class="overflow"><table>
    <thead><tr><th>Height</th><th>State</th><th>Reward</th><th>Region</th><th>Found</th></tr></thead>
    <tbody id="blocks"><tr><td colspan="5" class="unavailable">Loading…</td></tr></tbody>
  </table></div>
</main>

<footer>wyltekpool.com · <a href="terms.html">Terms</a> · <a href="faq.html">FAQ</a></footer>

<script type="module">
import { get, fill } from './assets/api.js';
import { hashrate, ckb, ts, stateBadge, esc } from './assets/format.js';

const card = (l, v) => `<div class="card"><div class="label">${l}</div><div class="value">${v}</div></div>`;

fill('#pool-cards', async () => {
  const p = await get('/api/v1/pool');
  return [
    ['Hashrate 10m', hashrate(p.hashrate_10m)],
    ['Hashrate 1h', hashrate(p.hashrate_1h)],
    ['Hashrate 24h', hashrate(p.hashrate_24h)],
    ['Active miners', p.active_miners],
    ['Active workers', p.active_workers],
    ['Round work', Number(p.round_work || 0).toExponential(2)],
  ].map(([l, v]) => card(l, esc(v))).join('');
});

fill('#network-cards', async () => {
  const n = await get('/api/v1/network');
  if (!n.available) return card('Network', 'unavailable');
  return [
    ['Tip height', '#' + Number(n.tip_height).toLocaleString()],
    ['Epoch', n.epoch],
    ['Compact target', n.compact_target],
  ].map(([l, v]) => card(l, esc(v))).join('');
});

fill('#edges', async () => {
  const edges = await get('/api/v1/edges');
  if (!edges.length) return '<tr><td colspan="4" class="unavailable">No regions registered.</td></tr>';
  return edges.map(e => `<tr><td>${esc(e.id)}</td><td>${esc(e.region)}</td>`
    + `<td>${stateBadge(e.status)}</td><td>${esc(ts(e.last_seen_at))}</td></tr>`).join('');
});

fill('#top', async () => {
  const { miners } = await get('/api/v1/miners/top?limit=25');
  if (!miners.length) return '<tr><td colspan="5" class="unavailable">No miners in the last 24 hours.</td></tr>';
  return miners.map((m, i) => `<tr><td>${i + 1}</td><td class="mono">${esc(m.address_truncated)}</td>`
    + `<td>${hashrate(Number(m.work_1h) / 3600)}</td><td>${hashrate(Number(m.work_24h) / 86400)}</td>`
    + `<td>${esc(m.workers)}</td></tr>`).join('');
});

fill('#payouts', async () => {
  const { payouts } = await get('/api/v1/payouts?limit=25');
  if (!payouts.length) return '<tr><td colspan="4" class="unavailable">No payments yet.</td></tr>';
  return payouts.map(p => `<tr><td class="mono">${esc(p.address_truncated)}</td>`
    + `<td>${ckb(p.amount_shannons)} CKB</td>`
    + `<td class="mono">${p.tx_hash ? esc(p.tx_hash.slice(0, 14)) + '…' : '—'}</td>`
    + `<td>${esc(ts(p.confirmed_at))}</td></tr>`).join('');
});

fill('#blocks', async () => {
  const { blocks } = await get('/api/v1/blocks?limit=50');
  if (!blocks.length) return '<tr><td colspan="5" class="unavailable">No blocks found yet.</td></tr>';
  return blocks.map(b => `<tr><td>${esc(b.height ?? '—')}</td><td>${stateBadge(b.state)}</td>`
    + `<td>${b.reward_shannons ? ckb(b.reward_shannons) + ' CKB' : '—'}</td>`
    + `<td>${esc(b.edge_id)}</td><td>${esc(ts(b.found_at))}</td></tr>`).join('');
});
</script>
</body>
</html>
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/site-pages.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add site/stats.html test/site-pages.test.mjs
git commit -m "feat(site): pool stats page with top miners and payments feeds"
```

---

### Task 12: Miner lookup page

**Files:**
- Create: `site/miner.html`
- Modify: `test/site-pages.test.mjs` (add `'miner.html'` to `PAGES`)

**Interfaces:**
- Consumes: `/api/v1/miners/:address` and its `/workers`, `/payouts`, `/blocks` sub-resources.
- Produces: nothing consumed by later tasks.

**Behaviour:** the address is read from the `?address=` query parameter so a miner can bookmark their own page. Submitting the form updates the URL without a reload.

- [ ] **Step 1: Add the page to the structural test**

In `test/site-pages.test.mjs`: add `'miner.html'` to `PAGES`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/site-pages.test.mjs`
Expected: FAIL — `ENOENT` on `site/miner.html`.

- [ ] **Step 3: Create the page**

Create `site/miner.html`:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Your Stats — Wyltek Pool</title>
<link rel="stylesheet" href="assets/site.css">
</head>
<body>
<header>
  <div class="brand">wyltek<span>pool</span></div>
  <nav>
    <a href="index.html">Home</a>
    <a href="start.html">Get Started</a>
    <a href="stats.html">Stats</a>
    <a href="miner.html" aria-current="page">Your Stats</a>
    <a href="faq.html">FAQ</a>
  </nav>
</header>

<main>
  <h1>Your stats</h1>
  <p class="lede">Enter your payout address. There is no login — the address is the lookup key.</p>

  <form id="lookup" style="margin:20px 0;">
    <input type="text" id="address" placeholder="ckb1..." autocomplete="off" spellcheck="false">
    <button class="btn" type="submit" style="margin-top:12px;">Look up</button>
  </form>

  <div id="result"><p class="faint">Enter an address above to see hashrate, balances and payouts.</p></div>
</main>

<footer>wyltekpool.com · <a href="terms.html">Terms</a> · <a href="faq.html">FAQ</a></footer>

<script type="module">
import { get, fill } from './assets/api.js';
import { hashrate, ckb, ts, stateBadge, esc } from './assets/format.js';

const card = (l, v) => `<div class="card"><div class="label">${l}</div><div class="value">${v}</div></div>`;
const input = document.querySelector('#address');

async function load(addr) {
  await fill('#result', async () => {
    const m = await get(`/api/v1/miners/${encodeURIComponent(addr)}`);
    if (m.error) return `<p class="unavailable">No miner found for that address. If you have just
      started mining, wait a minute for your first share to arrive.</p>`;
    const b = m.balances, s = m.stats;
    const cards = [
      ['Hashrate 10m', hashrate(Number(s.work_10m) / 600)],
      ['Hashrate 1h', hashrate(Number(s.work_1h) / 3600)],
      ['Hashrate 24h', hashrate(Number(s.work_24h) / 86400)],
      ['Shares', s.shares],
      ['Immature', ckb(b.immature) + ' CKB'],
      ['Confirmed', ckb(b.confirmed) + ' CKB'],
      ['Pending payout', ckb(b.pending_payout) + ' CKB'],
      ['Paid to date', ckb(b.paid) + ' CKB'],
    ].map(([l, v]) => card(l, esc(v))).join('');

    const [workers, payouts, blocks] = await Promise.all([
      get(`/api/v1/miners/${encodeURIComponent(addr)}/workers`),
      get(`/api/v1/miners/${encodeURIComponent(addr)}/payouts`),
      get(`/api/v1/miners/${encodeURIComponent(addr)}/blocks`),
    ]);

    const workerRows = workers.length
      ? workers.map(w => `<tr><td>${esc(w.worker_name)}</td>`
          + `<td>${hashrate(Number(w.work_1h) / 3600)}</td>`
          + `<td>${hashrate(Number(w.work_24h) / 86400)}</td>`
          + `<td>${esc(ts(w.last_share_at))}</td></tr>`).join('')
      : '<tr><td colspan="4" class="unavailable">No workers seen.</td></tr>';

    const payoutRows = payouts.length
      ? payouts.map(p => `<tr><td>${ckb(p.amount_shannons)} CKB</td><td>${stateBadge(p.item_state)}</td>`
          + `<td class="mono">${p.tx_hash ? esc(p.tx_hash.slice(0, 14)) + '…' : '—'}</td>`
          + `<td>${esc(ts(p.confirmed_at || p.broadcast_at))}</td></tr>`).join('')
      : '<tr><td colspan="4" class="unavailable">No payouts yet.</td></tr>';

    const blockRows = blocks.length
      ? blocks.map(b => `<tr><td>${esc(b.height ?? '—')}</td><td>${stateBadge(b.state)}</td>`
          + `<td>${b.reward_shannons ? ckb(b.reward_shannons) + ' CKB' : '—'}</td>`
          + `<td>${esc(ts(b.found_at))}</td></tr>`).join('')
      : '<tr><td colspan="4" class="unavailable">No blocks found by this miner yet.</td></tr>';

    return `
      <p class="mono faint" style="word-break:break-all;">${esc(m.address)}</p>
      <div class="cards">${cards}</div>
      <h2>Workers</h2>
      <div class="overflow"><table><thead><tr><th>Worker</th><th>1h</th><th>24h</th><th>Last share</th></tr></thead>
        <tbody>${workerRows}</tbody></table></div>
      <h2>Payouts</h2>
      <div class="overflow"><table><thead><tr><th>Amount</th><th>State</th><th>Transaction</th><th>When</th></tr></thead>
        <tbody>${payoutRows}</tbody></table></div>
      <h2>Blocks found</h2>
      <div class="overflow"><table><thead><tr><th>Height</th><th>State</th><th>Reward</th><th>Found</th></tr></thead>
        <tbody>${blockRows}</tbody></table></div>`;
  });
}

document.querySelector('#lookup').addEventListener('submit', e => {
  e.preventDefault();
  const addr = input.value.trim();
  if (!addr) return;
  history.replaceState(null, '', `?address=${encodeURIComponent(addr)}`);
  load(addr);
});

const initial = new URLSearchParams(location.search).get('address');
if (initial) { input.value = initial; load(initial); }
</script>
</body>
</html>
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test test/site-pages.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add site/miner.html test/site-pages.test.mjs
git commit -m "feat(site): miner lookup page with bookmarkable address"
```

---
### Task 13: FAQ and Terms

**Files:**
- Create: `site/faq.html`, `site/terms.html`
- Modify: `site/assets/config.js` (set `SUPPORT_URL`)
- Modify: `test/site-pages.test.mjs` (add both pages to `PAGES`)

**Interfaces:**
- Consumes: `api.js` (`policyLine`), `config.js` (`SUPPORT_URL`).
- Produces: nothing consumed by later tasks.

**Two values must be obtained from the operator before this task can complete** (spec §10). Do not invent them:
1. The support channel URL (Discord or Telegram invite).
2. The operator identity and jurisdiction named as custodian in the terms.

If either is not available, stop and ask rather than shipping a placeholder. A terms page naming no custodian is worse than no terms page, because it looks like a real legal document and is not one.

- [ ] **Step 1: Add both pages to the structural test**

In `test/site-pages.test.mjs`:

```javascript
const PAGES = ['index.html', 'start.html', 'stats.html', 'miner.html', 'faq.html', 'terms.html'];
```

- [ ] **Step 2: Add a test that terms names a custodian**

Append to `test/site-pages.test.mjs`:

```javascript
test('terms names a custodian and does not ship an unfilled placeholder', () => {
  const html = read('terms.html');
  assert.ok(!/OPERATOR_NAME|TODO|TBD|\[insert/i.test(html),
    'terms.html still contains an unfilled placeholder');
  // The scaffold marks the two operator-supplied values as HTML comments. Those
  // render as nothing at all, so a page shipped with them unfilled looks like a
  // finished legal document naming no custodian — worse than shipping none.
  assert.ok(!/<!--\s*(custodian|jurisdiction)/i.test(html),
    'terms.html still has the unfilled custodian/jurisdiction comment markers');
  assert.match(html, /custodian/i, 'terms must identify who holds miner funds');
});

test('support URL is configured before launch', () => {
  const cfg = readFileSync(join(SITE, 'assets', 'config.js'), 'utf8');
  const m = cfg.match(/SUPPORT_URL\s*=\s*'([^']*)'/);
  assert.ok(m, 'SUPPORT_URL must be declared');
  assert.notStrictEqual(m[1], '', 'SUPPORT_URL must be set before the site goes public');
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node --test test/site-pages.test.mjs`
Expected: FAIL — `ENOENT` on `site/faq.html`, and the support-URL test fails because `SUPPORT_URL` is still `''` from Task 9.

- [ ] **Step 4: Obtain the two operator values**

Ask the operator for the support channel URL and the custodian identity plus jurisdiction. Record them before continuing.

- [ ] **Step 5: Set the support URL**

In `site/assets/config.js`, replace:

```javascript
export const SUPPORT_URL = '';
```

with the real value, for example:

```javascript
export const SUPPORT_URL = 'https://discord.gg/REPLACE_WITH_REAL_INVITE';
```

Use the actual invite obtained in Step 4 — the string above is illustrative and would fail the test in Step 2 only if left literally as `''`, so do not rely on the test to catch a fake invite.

- [ ] **Step 6: Create the FAQ**

Create `site/faq.html`:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>FAQ — Wyltek Pool</title>
<link rel="stylesheet" href="assets/site.css">
</head>
<body>
<header>
  <div class="brand">wyltek<span>pool</span></div>
  <nav>
    <a href="index.html">Home</a>
    <a href="start.html">Get Started</a>
    <a href="stats.html">Stats</a>
    <a href="miner.html">Your Stats</a>
    <a href="faq.html" aria-current="page">FAQ</a>
  </nav>
</header>

<main>
  <h1>FAQ</h1>
  <p id="policy" class="lede">Loading policy…</p>

  <h3>How does the pool decide what I earn?</h3>
  <p>Difficulty-weighted PPLNS — Pay Per Last N Shares. When the pool finds a block,
     the reward is split across the most recent shares, weighted by how much work each
     share actually represented. You are paid for the work you contributed to the round
     that found the block, not for time connected.</p>

  <h3>Why does PPLNS mean I should not hop between pools?</h3>
  <p>Your shares only pay out when a block is found. If you leave right before the pool
     finds one, your recent shares are still in the window and are still paid. If you
     arrive right after a block, you start contributing to the next round. Hopping in
     and out mostly means you are absent for the payouts your own work earned.</p>

  <h3>Why is my balance "immature"?</h3>
  <p>A freshly found block cannot be spent immediately. CKB requires the coinbase reward
     to mature before it can be moved, and the block itself must first be confirmed as
     part of the canonical chain. Until then your share of it is shown as immature.
     If the block is orphaned, the reward does not exist and the immature balance is
     reversed — this is why the pool cannot pay out immediately.</p>

  <h3>When do I get paid?</h3>
  <p>Once a block matures, your share moves from immature to confirmed. When your
     confirmed balance reaches the minimum payout threshold, it is included in the next
     payout batch and sent on chain. The exact threshold is shown at the top of this page
     and on the <a href="start.html">Get Started</a> page.</p>

  <h3>My hashrate on the site looks lower than my miner reports.</h3>
  <p>The pool can only measure the shares you submit, so the figure is a statistical
     estimate over a window and will fluctuate. Compare the 24-hour figure rather than
     the 10-minute one. A persistent gap of more than a few percent usually means stale
     shares from latency — try a closer region.</p>

  <h3>What is a worker name?</h3>
  <p>Anything after the dot in your username, for example
     <code class="mono">ckb1…abcd.k7-01</code>. It exists purely so you can tell your rigs
     apart on your stats page. It has no effect on payment.</p>

  <h3>I started mining and nothing shows up.</h3>
  <p>Check that your username is your full CKB address, that you are connected to the
     right port, and give it two minutes for the first share to land. If it still shows
     nothing, ask on the support channel below.</p>

  <h3>Is this pool trustless?</h3>
  <p>No. It is operator-custodied: the pool holds your rewards between maturity and
     payout. You are trusting the operator not to lose or misappropriate them. Read the
     <a href="terms.html">terms and risk disclosure</a>. A trust-minimised successor is
     the longer-term plan, but it is not what is running today.</p>

  <h3>Where do I get help?</h3>
  <p id="support">Loading…</p>
</main>

<footer>wyltekpool.com · <a href="terms.html">Terms</a></footer>

<script type="module">
import { fill, policyLine } from './assets/api.js';
import { esc } from './assets/format.js';
import { SUPPORT_URL } from './assets/config.js';

fill('#policy', async () => esc(await policyLine()));

document.querySelector('#support').innerHTML = SUPPORT_URL
  ? `Ask on <a href="${esc(SUPPORT_URL)}">the support channel</a>.`
  : 'A support channel will be published before the pool opens publicly.';
</script>
</body>
</html>
```

- [ ] **Step 7: Create the terms page**

Create `site/terms.html`, substituting the custodian identity and jurisdiction obtained in Step 4 everywhere the text below reads *the operator named in Step 4*:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Terms and Risk Disclosure — Wyltek Pool</title>
<link rel="stylesheet" href="assets/site.css">
</head>
<body>
<header>
  <div class="brand">wyltek<span>pool</span></div>
  <nav>
    <a href="index.html">Home</a>
    <a href="start.html">Get Started</a>
    <a href="stats.html">Stats</a>
    <a href="miner.html">Your Stats</a>
    <a href="faq.html">FAQ</a>
  </nav>
</header>

<main>
  <h1>Terms and risk disclosure</h1>
  <p class="lede">Read this before pointing hashrate at the pool. It describes what the
     pool does with your rewards and what happens when things go wrong.</p>

  <div class="notice">
    <strong>This is a custodial service.</strong> Between the moment a block matures and
    the moment a payout transaction confirms, your rewards are held in a wallet controlled
    by the pool operator — the custodian. You are trusting the custodian to hold and remit
    those funds. There is no on-chain mechanism enforcing that obligation.
  </div>

  <h2>Who operates this pool</h2>
  <p>The pool is operated by <!-- custodian identity from Step 4 --> in
     <!-- jurisdiction from Step 4 -->, referred to here as the custodian.</p>

  <h2>What the pool does</h2>
  <p>The pool accepts mining shares, credits them under a difficulty-weighted PPLNS model,
     submits found blocks to the Nervos CKB network, and pays matured rewards to the payout
     address you supply as your mining username, less the pool fee shown on the site.</p>

  <h2>Risks you accept by mining here</h2>
  <ul>
    <li><strong>Custody risk.</strong> Rewards held pending payout could be lost through
        operator error, key loss, theft, or insolvency. There is no insurance and no
        deposit guarantee.</li>
    <li><strong>Orphaned blocks.</strong> A block that leaves the canonical chain pays
        nothing. Credits from an orphaned block are reversed, including credits already
        shown as immature in your balance.</li>
    <li><strong>Payout address errors.</strong> Payouts go to the address in your mining
        username. An address you do not control, or a mistyped one, cannot be recovered.
        Verify it before you start.</li>
    <li><strong>Availability.</strong> The pool may be unavailable, may be discontinued,
        or may change its fee or minimum payout. Notice will be given where practical
        but is not guaranteed.</li>
    <li><strong>No warranty.</strong> The service is provided as is, without warranty of
        any kind, to the maximum extent permitted by law.</li>
  </ul>

  <h2>Fees</h2>
  <p>The pool fee and minimum payout in force are published live on the site and are read
     from the running pool configuration, not written into these terms. The current values
     are: <span id="policy">loading…</span></p>

  <h2>Data</h2>
  <p>The pool records your payout address, worker names, submitted shares, and payouts.
     The public pages show mining statistics and shortened payout addresses. Full payout
     addresses are shown only on a lookup of that specific address, which anyone may
     perform — the same visibility a block explorer provides. The pool does not publish
     IP addresses or session identifiers.</p>

  <h2>Changes</h2>
  <p>These terms may change. Continuing to mine after a change constitutes acceptance of it.</p>
</main>

<footer>wyltekpool.com · <a href="faq.html">FAQ</a></footer>

<script type="module">
import { fill, policyLine } from './assets/api.js';
import { esc } from './assets/format.js';
fill('#policy', async () => esc(await policyLine()));
</script>
</body>
</html>
```

- [ ] **Step 8: Run test to verify it passes**

Run: `node --test test/site-pages.test.mjs`
Expected: PASS — including the custodian and support-URL tests.

- [ ] **Step 9: Run the whole unit suite**

Run: `npm test && npm run lint`
Expected: PASS.

- [ ] **Step 10: Commit**

```bash
git add site/faq.html site/terms.html site/assets/config.js test/site-pages.test.mjs
git commit -m "feat(site): FAQ and custodial risk disclosure"
```

---

### Task 14: Deployment — tunnel, Pages, Worker, DNS, runbook

Every step here is verify-or-create: if the resource already exists, confirm it matches and move on.

**Files:**
- Modify: `deploy/proxy/cloudflared.yml`
- Modify: `docs/interim-pool/RUNBOOK.md`

**Interfaces:**
- Consumes: `worker/wrangler.toml` (Task 8), `site/` (Tasks 9–13).
- Produces: a live site and API.

- [ ] **Step 1: Verify the Cloudflare zone**

Confirm `wyltekpool.com` is on Cloudflare and its nameservers are delegated (RUNBOOK §10b). If not, add the zone and update the registrar's nameservers before continuing — DNS propagation takes roughly 10 minutes and blocks every later step.

- [ ] **Step 2: Rewrite the tunnel config**

Replace `deploy/proxy/cloudflared.yml` with:

```yaml
# cloudflared — exposes the pool API to the Cloudflare edge with NO inbound
# ports open on the pool host. The origin makes an outbound connection; the
# home IP is never in DNS and never reachable directly.
#
# Setup (verify-or-create — skip any step already done):
#   cloudflared tunnel login
#   cloudflared tunnel create pool
#   cloudflared tunnel route dns pool origin-api.wyltekpool.com
#   cloudflared tunnel run pool
#
# The public API is api.wyltekpool.com (the Worker). The Worker forwards to
# origin-api.wyltekpool.com, which is this tunnel. Miners never hit the origin
# hostname directly, but it is not a secret: the protection is that nothing
# reaches the pool host except through Cloudflare.
#
# Stratum (:3333) is NOT here. It is raw TCP and Cloudflare's free plan proxies
# HTTP only. Pre-launch tester access is over Tailscale (RUNBOOK §8); public
# launch uses the VPS proxy in deploy/proxy/setup-vps.sh.

tunnel: pool
credentials-file: /root/.cloudflared/<tunnel-id>.json

ingress:
  - hostname: origin-api.wyltekpool.com
    service: http://127.0.0.1:8080
  - service: http_status:404
```

- [ ] **Step 3: Start the tunnel and verify the origin is reachable through it**

Run on the pool host: `cloudflared tunnel run pool`
Then from any machine: `curl -s https://origin-api.wyltekpool.com/api/v1/policy | head -c 200`
Expected: JSON policy output. If it fails, the API is not listening on `127.0.0.1:8080` — check `POOL_API_BIND` from Task 3.

- [ ] **Step 4: Confirm the origin is NOT reachable directly**

From outside your network: `curl -s --max-time 5 http://<your-public-ip>:8080/api/v1/pool`
Expected: connection refused or timeout. **If this returns JSON, Task 3 did not take effect** — the API is still on `0.0.0.0` and the home IP is exposed. Stop and fix before continuing.

- [ ] **Step 5: Deploy the Worker**

Run: `cd worker && npx wrangler deploy`
Then: `curl -s https://api.wyltekpool.com/api/v1/policy | head -c 200`
Expected: the same JSON, now via the Worker.

- [ ] **Step 6: Verify the allowlist and rate limiter in production**

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://api.wyltekpool.com/admin
curl -s -o /dev/null -w '%{http_code}\n' https://api.wyltekpool.com/api/v1/pool
for i in $(seq 1 80); do curl -s -o /dev/null -w '%{http_code} ' https://api.wyltekpool.com/api/v1/miners/top; done; echo
```

Expected: `404` for `/admin`; `200` for `/api/v1/pool`; the burst loop shows `200`s then `429`s once the feed bucket drains. A loop that never returns `429` means the KV binding is misconfigured — check the namespace id in `wrangler.toml`.

- [ ] **Step 7: Verify caching is working**

```bash
curl -s -D - -o /dev/null https://api.wyltekpool.com/api/v1/pool | grep -i x-cache
curl -s -D - -o /dev/null https://api.wyltekpool.com/api/v1/pool | grep -i x-cache
curl -s -D - -o /dev/null 'https://api.wyltekpool.com/api/v1/pool?cachebust=12345' | grep -i x-cache
```

Expected: `MISS` then `HIT`, and the third request also `HIT` — proving unknown query parameters cannot bust the cache. If the third shows `MISS`, `cacheKeyFor` is not being applied.

- [ ] **Step 8: Deploy the site to Cloudflare Pages**

In the Cloudflare dashboard: Workers & Pages → Create → Pages → connect this repository.
Set **build command**: (leave empty). Set **build output directory**: `site`.
Deploy, then add the custom domain `wyltekpool.com` (and `www`).

- [ ] **Step 9: End-to-end check in a browser**

Open `https://wyltekpool.com`. Confirm: pool cards populate; no CORS error in the console; `/start.html` shows the private-beta notice; `/stats.html` shows truncated addresses only; `/miner.html` finds a known address.

Then confirm graceful degradation: stop the tunnel on the pool host, hard-reload the site, and check that pages still render with "Pool data unavailable right now" rather than breaking. Restart the tunnel.

- [ ] **Step 10: Confirm no full address is reachable through a public feed**

```bash
curl -s https://api.wyltekpool.com/api/v1/payouts | grep -o 'ckb1[a-z0-9]*' | awk '{ print length }' | sort -u
curl -s https://api.wyltekpool.com/api/v1/miners/top | grep -o 'ckb1[a-z0-9]*' | awk '{ print length }' | sort -u
```

Expected: only short lengths (the 6-character truncated prefix). Any full-length CKB address here is a privacy defect — stop and fix Task 4 or 5.

- [ ] **Step 11: Set up Tailscale tester access**

On the pool host: `tailscale up` (verify-or-create).
For each tester: share the tailnet node or add them to the tailnet, and give them
`stratum+tcp://<tailscale-ip>:3333`.
Verify no public stratum port is open: from outside, `nc -vz <your-public-ip> 3333`
Expected: refused or timeout.

- [ ] **Step 12: Update the runbook**

In `docs/interim-pool/RUNBOOK.md`, add a section after §8 documenting: the site and Worker deployment, the `origin-api` tunnel hostname, the KV namespace, that `POOL_API_BIND` defaults to loopback, and that pre-launch tester access is over Tailscale with no public stratum port. Cross-reference `docs/superpowers/specs/2026-08-24-public-site-design.md`.

- [ ] **Step 13: Final full test run**

Run: `npm test && npm run lint && npm run test:db`
Expected: PASS. Ensure the Postgres CI container is running first (`./deploy/pg-test.sh`) so `test:db` does not silently skip.

- [ ] **Step 14: Commit**

```bash
git add deploy/proxy/cloudflared.yml docs/interim-pool/RUNBOOK.md
git commit -m "docs: deploy public site, API Worker and tunnel"
```

---

## Verification checklist

Before considering this plan complete:

- [ ] `npm test` passes (unit: truncate, bind, format, worker-decide, site-pages)
- [ ] `npm run test:db` passes with the CI container running, and did **not** skip
- [ ] `npm run lint` passes
- [ ] No public feed returns a full CKB address (Task 14 Step 10)
- [ ] The origin is not reachable on the public IP (Task 14 Step 4)
- [ ] `/admin` returns 404 through the Worker (Task 14 Step 6)
- [ ] An unknown query parameter does not bust the cache (Task 14 Step 7)
- [ ] The site renders with the API down (Task 14 Step 9)
- [ ] No public stratum port is open (Task 14 Step 11)
- [ ] `SUPPORT_URL` and the custodian identity are real values, not placeholders

## Security review

Per the repository's code-review standards and spec §11, this work requires a
security review before merge — it touches public input handling, database
queries, and a financial system's public surface. Review at minimum: the CORS
origin check, the route allowlist, rate-limit bypass, SQL parameterisation in
the two new endpoints, and that no full payout address is reachable through a
public feed.
