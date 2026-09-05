'use strict';
/**
 * payout-rejected.test.js — what recovery does with a REJECTED transaction.
 *
 * 2026-09-04, live: arming the wallet put two batches built four days apart
 * into the mempool competing for the same input. The newer one won by fee and
 * the node reported the older as
 *   {"type":"RBFRejected","description":"RBF rejected: replaced by tx 0x…"}
 *
 * recoverPendingBatches read that status, fell through
 *   if (status !== 'committed') return false;
 * and did nothing. The batch stayed BROADCAST forever behind a transaction
 * that can never confirm, its ledger reservation never released, so 373.39 CKB
 * owed to a miner was neither paid nor re-queued — silently, with
 * pool_wallet_payout_errors_total still reading 0.
 *
 * The conservatism was deliberate ("missing chain evidence is not proof that a
 * send failed") but it conflates NO evidence with DEFINITIVE NEGATIVE evidence.
 * A rejection is the node stating the transaction is dead, with a reason.
 *
 * Voiding is only safe once the replacement is committed: until then both
 * transactions are theoretically live, and returning the balance early risks
 * paying twice.
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { createDb } = require('../src/accounting/db.js');
const { createPayoutWorker } = require('../src/wallet/payout-worker.js');
const { postEntry, balanceFor, ACCOUNTS } = require('../src/accounting/ledger.js');
const { destructiveDbUrl } = require('./tools/test-db.js');

const DB_URL = destructiveDbUrl();
const MIGRATIONS = path.join(__dirname, '..', 'db', 'migrations');
const TX = '0x' + 'cc'.repeat(32);
const REPLACEMENT = '0x' + 'dd'.repeat(32);
const AMOUNT = '100000000000';
const LIMITS = { maxBatchShannons: '200000000000', maxDailyShannons: '1000000000000' };

let dbReady = false;
try { execSync('docker exec pool-pg-test pg_isready -U pool >/dev/null 2>&1'); dbReady = true; }
catch { dbReady = false; }

/**
 * @param {string|null} replacementStatus status the replacement tx reports,
 *   or null for a rejection with no replacement named.
 */
function makeNode(replacementStatus, { type = 'RBFRejected' } = {}) {
  return {
    async rpc(method, [hash]) {
      if (method !== 'get_transaction') throw new Error(`unexpected rpc ${method}`);
      if (hash === TX) {
        return {
          transaction: { hash: TX, inputs: [], outputs: [] },
          tx_status: {
            status: 'rejected',
            // ckb 0.209 returns `reason` as a JSON-ENCODED STRING, not an
            // object. The first version of this mock returned an object, which
            // encoded a misreading of the RPC: the code indexed .type/.description
            // on a string, silently got undefined for both, and shipped unable to
            // detect any RBF rejection. The tests passed the whole way. Keep this
            // a string — it is what the node sends.
            reason: JSON.stringify({
              type,
              description: replacementStatus
                ? `RBF rejected: replaced by tx Byte32(${REPLACEMENT})`
                : 'rejected for an unrelated reason',
            }),
          },
        };
      }
      if (hash === REPLACEMENT && replacementStatus) {
        return {
          transaction: { hash: REPLACEMENT, inputs: [], outputs: [] },
          tx_status: { status: replacementStatus },
        };
      }
      return null;
    },
  };
}

async function reset(db) {
  await db.query('TRUNCATE payout_items, payout_batches, ledger_entries, miners CASCADE');
}

/** A BROADCAST batch with its reservation posted, exactly as the live one was. */
async function seedBroadcastBatch(db) {
  const minerId = (await db.query(
    `INSERT INTO miners (payout_address, network) VALUES ('ckb1qrejected', 'ckb')
     ON CONFLICT (payout_address) DO UPDATE SET last_seen_at = now() RETURNING id`)).rows[0].id;
  const batchId = (await db.query(
    `INSERT INTO payout_batches (id, state, built_at, broadcast_at, tx_hash, raw_tx_or_ref)
     VALUES (gen_random_uuid(), 'BROADCAST', now(), now(), $1, '{"signed":true}')
     RETURNING id`, [TX])).rows[0].id;
  await db.query(
    `INSERT INTO payout_items (batch_id, miner_id, amount_shannons, state)
     VALUES ($1, $2, $3, 'BROADCAST')`, [batchId, minerId, AMOUNT]);
  // the reservation: CONFIRMED -> PENDING_PAYOUT, as reserveItem posts it
  await postEntry(db, {
    accountType: ACCOUNTS.CONFIRMED, minerId, amountShannons: `-${AMOUNT}`,
    referenceType: 'payout', referenceId: String(batchId),
    idempotencyKey: `payout:reserve:${batchId}:${minerId}:confirmed`,
  });
  await postEntry(db, {
    accountType: ACCOUNTS.PENDING_PAYOUT, minerId, amountShannons: AMOUNT,
    referenceType: 'payout', referenceId: String(batchId),
    idempotencyKey: `payout:reserve:${batchId}:${minerId}:pending`,
  });
  return { batchId: String(batchId), minerId: String(minerId) };
}

const worker = db => createPayoutWorker({
  db, limits: LIMITS, keystore: null, builder: null, logger: { log() {} },
});

test('rejected payout transactions', { timeout: 60000, skip: !dbReady }, async t => {
  const db = createDb(DB_URL);
  t.after(() => db.close());
  await db.migrate(MIGRATIONS);

  await t.test('RBF-rejected with a committed replacement is voided and re-queued', async () => {
    await reset(db);
    const { batchId, minerId } = await seedBroadcastBatch(db);
    const w = worker(db);

    await w.recoverPendingBatches(makeNode('committed'));

    const b = (await db.query('SELECT state FROM payout_batches WHERE id = $1', [batchId])).rows[0];
    assert.strictEqual(b.state, 'VOIDED', 'a dead transaction must not leave the batch BROADCAST');

    const pending = await balanceFor(db, minerId, [ACCOUNTS.PENDING_PAYOUT]);
    const confirmed = await balanceFor(db, minerId, [ACCOUNTS.CONFIRMED]);
    assert.strictEqual(pending, 0n, 'the reservation must be released');
    assert.strictEqual(confirmed, 0n,
      'and returned to CONFIRMED so the miner can be batched again ' +
      '(seed posted -AMOUNT, void posts +AMOUNT, net 0 against a 0 opening balance)');
  });

  await t.test('voiding twice does not double-reverse the ledger', async () => {
    await reset(db);
    const { batchId, minerId } = await seedBroadcastBatch(db);
    const w = worker(db);

    await w.recoverPendingBatches(makeNode('committed'));
    const after1 = await balanceFor(db, minerId, [ACCOUNTS.CONFIRMED]);
    await w.recoverPendingBatches(makeNode('committed'));
    const after2 = await balanceFor(db, minerId, [ACCOUNTS.CONFIRMED]);

    assert.strictEqual(after2, after1, 'recovery runs every tick; it must be idempotent');
    const rows = (await db.query(
      `SELECT count(*)::int AS n FROM ledger_entries WHERE reference_id = $1`, [batchId])).rows[0];
    assert.strictEqual(rows.n, 4, 'exactly two reserve entries and two void entries');
  });

  // The test above is satisfied by the state guard alone: once the batch is
  // VOIDED, confirmBatch returns before reaching the rejection path, so the
  // ledger keys are never exercised. This forces the batch back to BROADCAST to
  // re-enter that path — the shape a concurrent worker or a replayed recovery
  // would take — so the idempotency keys have to carry it on their own.
  await t.test('re-entering the void path cannot post the reversal twice', async () => {
    await reset(db);
    const { batchId, minerId } = await seedBroadcastBatch(db);
    const w = worker(db);

    await w.recoverPendingBatches(makeNode('committed'));
    const after1 = await balanceFor(db, minerId, [ACCOUNTS.CONFIRMED]);

    await db.query(`UPDATE payout_batches SET state = 'BROADCAST' WHERE id = $1`, [batchId]);
    await w.recoverPendingBatches(makeNode('committed'));

    assert.strictEqual(await balanceFor(db, minerId, [ACCOUNTS.CONFIRMED]), after1,
      'a second reversal would credit the miner twice for one voided batch');
    const rows = (await db.query(
      `SELECT count(*)::int AS n FROM ledger_entries WHERE reference_id = $1`, [batchId])).rows[0];
    assert.strictEqual(rows.n, 4, 'still exactly two reserve and two void entries');
  });

  // Until the replacement is committed, both transactions could still land.
  await t.test('a still-pending replacement does NOT void the batch', async () => {
    await reset(db);
    const { batchId, minerId } = await seedBroadcastBatch(db);
    const w = worker(db);

    await w.recoverPendingBatches(makeNode('proposed'));

    const b = (await db.query('SELECT state FROM payout_batches WHERE id = $1', [batchId])).rows[0];
    assert.notStrictEqual(b.state, 'VOIDED',
      'releasing the reservation while the replacement could still land risks paying twice');
    const pending = await balanceFor(db, minerId, [ACCOUNTS.PENDING_PAYOUT]);
    assert.strictEqual(pending, BigInt(AMOUNT), 'reservation stays held');
  });

  // The original defect was silence, not the refusal to act.
  await t.test('a rejection it will not act on is still recorded, not swallowed', async () => {
    await reset(db);
    const { batchId } = await seedBroadcastBatch(db);
    const w = worker(db);

    await w.recoverPendingBatches(makeNode(null, { type: 'Malformed' }));

    const b = (await db.query(
      'SELECT state, error FROM payout_batches WHERE id = $1', [batchId])).rows[0];
    assert.ok(b.error, 'the rejection reason must be recorded on the batch');
    assert.match(b.error, /reject/i);
    assert.ok(w.stats.rejected >= 1,
      'and counted, so pool_wallet metrics cannot read 0 while a payout is stuck');
  });
});
