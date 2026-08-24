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
  assert.strictEqual(typeof pool.round_since, 'string', 'pool exposes the round window boundary as a string');
  const since = new Date(pool.round_since);
  assert.ok(!Number.isNaN(since.getTime()), 'round_since must be a parseable timestamp');
  const ageMs = Date.now() - since.getTime();
  assert.ok(ageMs > 55 * 60 * 1000 && ageMs < 65 * 60 * 1000,
    `round_since should reflect the block found ~1h ago, got age ${ageMs}ms`);
});

test('round_work falls back to a bounded 24h window when no block has ever been found', { timeout: 60000, skip: !dbReady }, async t => {
  const db = createDb(DB_URL);
  t.after(() => db.close());
  await db.migrate(MIGRATIONS);
  await db.query('TRUNCATE share_events, blocks, miners, workers, sessions, ledger_entries, ingested_events, edges, edge_boots, payout_batches, payout_items CASCADE');

  const m = (await db.query(`INSERT INTO miners (payout_address, network) VALUES ($1,'ckb') RETURNING id`,
    ['ckb1qyqt8xaupvm8837nv3gtc9x0ekkj64vud3jqfwyw5v'])).rows[0];
  const w = (await db.query(`INSERT INTO workers (miner_id, worker_name) VALUES ($1,'k7-01') RETURNING id`, [m.id])).rows[0];
  await db.query(`INSERT INTO edges (id, region, status) VALUES ($1,'test','active')`, [EDGE]);

  // blocks table is deliberately left empty — no block has ever been found.
  // Work older than 24h must NOT count.
  await seedShare(db, { minerId: m.id, workerId: w.id, seq: 1, secsAgo: 25 * 3600, work: 9_000_000 });
  // Work within 24h MUST count.
  await seedShare(db, { minerId: m.id, workerId: w.id, seq: 2, secsAgo: 3600, work: 4_000_000 });

  const api = createApiServer({ db, policy: POLICY, logger: { log: () => {} } });
  const server = api.server.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const pool = await fetch(base + '/api/v1/pool').then(r => r.json());

  assert.strictEqual(pool.round_work, '4000000',
    'with no block ever found, round work falls back to the bounded 24h window, excluding the 25h-old share');
  const since = new Date(pool.round_since);
  assert.ok(!Number.isNaN(since.getTime()), 'round_since must be a parseable timestamp');
  const ageMs = Date.now() - since.getTime();
  assert.ok(ageMs > 23.5 * 3600 * 1000 && ageMs < 24.5 * 3600 * 1000,
    `round_since should be ~24h ago (the fallback window) when no block exists, got age ${ageMs}ms`);
});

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
  assert.strictEqual(payouts[0].batch_state, 'CONFIRMED');

  const body = JSON.stringify(payouts);
  assert.ok(!body.includes(PAID), 'full payout address must never appear in the feed');
  assert.ok(!body.includes(UNPAID), 'unconfirmed miner must not appear at all');

  // The clamp itself is proven by the unit tests in test/clamp-limit.test.js
  // (a 1-row table can't distinguish "clamped to 100" from "not clamped at
  // all"); this is only a smoke check that an oversized limit doesn't error.
  const clamped = await fetch(base + '/api/v1/payouts?limit=9999').then(r => r.json());
  assert.ok(Array.isArray(clamped.payouts), 'an oversized limit does not error');
});

test('GET /api/v1/miners/top: ranked, truncated, excludes idle miners', { timeout: 60000, skip: !dbReady }, async t => {
  const db = createDb(DB_URL);
  t.after(() => db.close());
  await db.migrate(MIGRATIONS);
  await db.query('TRUNCATE share_events, blocks, miners, workers, sessions, ledger_entries, ingested_events, edges, edge_boots, payout_batches, payout_items CASCADE');
  await db.query(`INSERT INTO edges (id, region, status) VALUES ($1,'test','active')`, [EDGE]);

  const BIG = 'ckb1qyqt8xaupvm8837nv3gtc9x0ekkj64vud3jqfwyw5v';
  const SMALL = 'ckb1qyqf92cnl8dqk0z0dxrxlz4kkkkkkkkkkkqzzzzzz';
  const IDLE = 'ckb1qyqidle0000000000000000000000000000qaaaaa';
  const STALE = 'ckb1qyqstale000000000000000000000000000qbbbbb';

  const mk = async (addr, name) => {
    const m = (await db.query(`INSERT INTO miners (payout_address, network) VALUES ($1,'ckb') RETURNING id`, [addr])).rows[0];
    const w = (await db.query(`INSERT INTO workers (miner_id, worker_name) VALUES ($1,$2) RETURNING id`, [m.id, name])).rows[0];
    return { m, w };
  };
  const big = await mk(BIG, 'k7-01');
  const small = await mk(SMALL, 'k7-02');
  await mk(IDLE, 'k7-03');    // registered but no shares at all
  const stale = await mk(STALE, 'k7-04');

  // Differing digit lengths deliberately: a lexicographic (text) sort would
  // rank '9000000' above '10000000' ('1' < '9'), while a numeric sort ranks
  // 10,000,000 first. This is the only shape that can catch an ORDER BY that
  // sorts the ::text-cast output column instead of the raw numeric sum.
  await seedShare(db, { minerId: big.m.id, workerId: big.w.id, seq: 1, secsAgo: 300, work: 10_000_000 });
  await seedShare(db, { minerId: small.m.id, workerId: small.w.id, seq: 2, secsAgo: 300, work: 9_000_000 });
  // All older than 24h: must not appear on the leaderboard at all.
  await seedShare(db, { minerId: stale.m.id, workerId: stale.w.id, seq: 3, secsAgo: 25 * 3600, work: 5_000_000 });

  const api = createApiServer({ db, policy: POLICY, logger: { log: () => {} } });
  const server = api.server.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const { miners } = await fetch(base + '/api/v1/miners/top').then(r => r.json());
  assert.strictEqual(miners.length, 2, 'miners with no recent (or only stale) work are excluded');
  assert.strictEqual(miners[0].address_truncated, 'ckb1qy…fwyw5v', 'numerically-larger miner (10,000,000) ranks first');
  assert.strictEqual(miners[0].work_1h, '10000000');
  assert.strictEqual(miners[0].workers, 1);
  assert.strictEqual(miners[1].address_truncated, 'ckb1qy…zzzzzz', 'numerically-smaller miner (9,000,000) ranks second despite sorting after "10000000" lexicographically');
  assert.strictEqual(miners[1].work_1h, '9000000');
  assert.strictEqual(miners[1].workers, 1);

  const body = JSON.stringify(miners);
  for (const full of [BIG, SMALL, IDLE, STALE]) {
    assert.ok(!body.includes(full), `full address ${full} must never appear in the leaderboard`);
  }

  // `top` must not be mistaken for a payout address by the :address route.
  assert.ok(!('error' in await fetch(base + '/api/v1/miners/top').then(r => r.json())),
    '/miners/top routes to the leaderboard, not the address lookup');
});
