#!/usr/bin/env node
'use strict';
/**
 * main.js — pool-wallet service.
 *
 * Reconciles treasury income on every deployment. Payout capability exists
 * only when a validated key is configured, and broadcast remains gated by
 * POOL_WALLET_ARMED=1 (with dry-run always overriding it).
 *
 *   POOL_DB_URL=... POOL_NODE_RPC=http://127.0.0.1:8114 node src/wallet/main.js
 */

const { createDb } = require('../accounting/db.js');
const { createRpcClient } = require('../edge/rpc.js');
const { createReconciler } = require('./reconciler.js');
const { snapshotTreasuryLocks } = require('./treasury.js');
const { loadKeystore } = require('./keystore.js');
const { createCkbInProcessBuilder } = require('./tx-builder-inprocess.js');
const { createPayoutWorker } = require('./payout-worker.js');
const { createColdSweepWorker } = require('./sweep.js');
const { BUILD_INFO, buildInfoMetricLines } = require('../common/build-info.js');

// kept as an export for tests that assert the stanza is present; derived from
// the shared renderer so the literal lives in exactly one place
const HELP_BUILD = buildInfoMetricLines()[0];

/**
 * Receipt state read from the database, not accumulated in process.
 * An in-process counter resets on restart and can drift from the table it
 * claims to describe; these figures are the table.
 */
async function readReceiptCounts(db) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE confirmed_at IS NOT NULL AND voided_at IS NULL)::int AS confirmed,
            count(*) FILTER (WHERE confirmed_at IS NULL     AND voided_at IS NULL)::int AS pending,
            count(*) FILTER (WHERE voided_at IS NOT NULL)::int AS voided
       FROM treasury_receipts`);
  return rows[0];
}

/**
 * A whole-day policy period from the environment. An unparseable value is a
 * configuration error, not a reason to fall back to NaN — every comparison
 * against NaN is false, which would silently disable the policy it configures.
 */
function policyDays(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const days = Number(raw);
  if (!Number.isFinite(days) || days < 0) {
    throw new Error(`${name} must be a non-negative number of days, got "${raw}"`);
  }
  return days;
}

/** Only the exact opt-in value arms broadcast; dry-run always wins. */
function isArmed(env) {
  if (env.POOL_WALLET_DRY_RUN === '1') return false;
  return env.POOL_WALLET_ARMED === '1';
}

/** Validate key identity and assemble the payout runtime without starting I/O. */
function configurePayout({
  env,
  db,
  nodeUrl,
  rpcClient = null,
  logger = console,
  loadKeystoreFn = loadKeystore,
  createBuilderFn = createCkbInProcessBuilder,
  createWorkerFn = createPayoutWorker,
  createSweepWorkerFn = createColdSweepWorker,
}) {
  const requestedArmed = isArmed(env);
  const keyPath = env.POOL_WALLET_KEY;
  if (!keyPath) {
    if (requestedArmed) {
      logger.log('WALLET', 'POOL_WALLET_ARMED=1 ignored: no POOL_WALLET_KEY configured');
    }
    return { keystore: null, payoutWorker: null, armed: false };
  }

  const keystore = loadKeystoreFn({
    keyPath,
    expectedAddress: env.POOL_WALLET_EXPECTED_ADDRESS || null,
    network: env.POOL_WALLET_NETWORK || 'ckb',
  });
  const txBuilder = createBuilderFn({
    rpcUrl: nodeUrl,
    indexerUrl: env.POOL_INDEXER_URL || null,
    privateKey: keystore.privateKey,
    feeRateShannons: parseInt(env.POOL_WALLET_FEE_RATE_SHANNONS || '1000', 10),
    logger,
  });
  const payoutWorker = createWorkerFn({
    db,
    txBuilder,
    rpcClient,
    minimumPayoutShannons: env.POOL_MIN_PAYOUT_SHANNONS || '100000000000',
    dustInactiveDays: policyDays(env, 'POOL_DUST_INACTIVE_DAYS', 3),
    // 0 = never forfeit. Moving a miner's balance to the pool is a policy act
    // that must be switched on in the unit file, never inherited from a default.
    forfeitAfterDays: policyDays(env, 'POOL_DUST_FORFEIT_DAYS', 0),
    limits: {
      maxBatchShannons: env.POOL_WALLET_MAX_BATCH_SHANNONS || '200000000000',
      maxDailyShannons: env.POOL_WALLET_MAX_DAILY_SHANNONS || '1000000000000',
    },
    logger,
  });
  let sweepWorker = null;
  if (env.POOL_WALLET_COLD_ADDRESS) {
    if (!env.POOL_INDEXER_URL) {
      throw new Error('POOL_INDEXER_URL is required when cold sweeps are configured');
    }
    sweepWorker = createSweepWorkerFn({
      db,
      txBuilder,
      rpcClient,
      coldAddress: env.POOL_WALLET_COLD_ADDRESS,
      treasuryLockArgs: keystore.lock.args,
      floatShannons: env.POOL_WALLET_FLOAT_SHANNONS || '500000000000',
      network: env.POOL_WALLET_NETWORK || 'ckb',
      logger,
    });
  }
  logger.log('WALLET', `signing key loaded for ${keystore.address}; armed=${requestedArmed}`);
  return { keystore, payoutWorker, sweepWorker, armed: requestedArmed };
}

/**
 * Run payout work behind one testable safety boundary. Unarmed wallets may
 * construct/reserve a database batch but never call the broadcast state
 * machine. Payout failures have their own counter and never abort the other
 * wallet passes.
 */
async function runPayoutPass({ payoutWorker, armed, metrics, logger = console }) {
  if (!payoutWorker) return null;
  try {
    if (armed) return await payoutWorker.runOnce();
    const miners = await payoutWorker.eligibleMiners();
    if (miners.length === 0) return null;
    return await payoutWorker.createBatch(miners);
  } catch (error) {
    metrics.payout_errors = (metrics.payout_errors || 0) + 1;
    logger.log('PAYOUT', `tick failed: ${error.message}`);
    return null;
  }
}

/** Cold movement is stricter than batch construction: unarmed means no call. */
async function runSweepPass({ sweepWorker, armed, metrics, logger = console }) {
  if (!sweepWorker || !armed) return null;
  try {
    return await sweepWorker.runOnce();
  } catch (error) {
    metrics.sweep_errors = (metrics.sweep_errors || 0) + 1;
    logger.log('SWEEP', `tick failed: ${error.message}`);
    return null;
  }
}

/**
 * @param {{ticks?: number, rpc_errors?: number, snapshot_errors?: number}} m  process-scoped counters
 * @param {{total?: number, confirmed?: number, pending?: number, voided?: number}} counts
 *   receipt gauges, freshly read from the database — these transition between
 *   states (pending -> confirmed | voided), so they are NOT `_total` counters.
 */
function buildMetrics(m, counts = {}) {
  return [
    ...buildInfoMetricLines(),
    `pool_wallet_ticks_total ${m.ticks || 0}`,
    `pool_wallet_rpc_errors_total ${m.rpc_errors || 0}`,
    // separate from rpc_errors: a snapshot-write failure is an observability
    // fault, not a reconciliation fault, and must not masquerade as one
    `pool_wallet_snapshot_errors_total ${m.snapshot_errors || 0}`,
    `pool_wallet_payout_errors_total ${m.payout_errors || 0}`,
    `pool_wallet_sweep_errors_total ${m.sweep_errors || 0}`,
    `pool_wallet_insolvency_total ${m.insolvency || 0}`,
    // A rejected transaction leaves its batch behind a tx that can never
    // confirm. Recovery only auto-voids the provable case, so this is what
    // makes the rest visible instead of silent (2026-09-04).
    '# TYPE pool_wallet_rejected_total counter',
    `pool_wallet_rejected_total ${m.rejected || 0}`,
    '# TYPE pool_wallet_forfeited_shannons_total counter',
    `pool_wallet_forfeited_shannons_total ${m.forfeited_shannons || 0}`,
    '# HELP pool_wallet_receipts_total treasury receipts recorded, any state (read from the database, not accumulated in process)',
    '# TYPE pool_wallet_receipts_total gauge',
    `pool_wallet_receipts_total ${counts.total || 0}`,
    '# HELP pool_wallet_receipts_confirmed treasury receipts confirmed (payout block reached confirmation depth with an unchanged cellbase)',
    '# TYPE pool_wallet_receipts_confirmed gauge',
    `pool_wallet_receipts_confirmed ${counts.confirmed || 0}`,
    '# HELP pool_wallet_receipts_pending treasury receipts recorded but not yet confirmed or voided',
    '# TYPE pool_wallet_receipts_pending gauge',
    `pool_wallet_receipts_pending ${counts.pending || 0}`,
    '# HELP pool_wallet_receipts_voided treasury receipts voided (payout block cellbase changed before confirmation)',
    '# TYPE pool_wallet_receipts_voided gauge',
    `pool_wallet_receipts_voided ${counts.voided || 0}`,
  ].join('\n') + '\n';
}

async function main() {
  const db = createDb(process.env.POOL_DB_URL || 'postgres://pool:pooltest@127.0.0.1:5433/pooltest');
  await db.migrate(require('node:path').join(__dirname, '..', '..', 'db', 'migrations'));

  const nodeUrl = process.env.POOL_NODE_RPC || 'http://127.0.0.1:8114';
  const rpcClient = createRpcClient({
    host: nodeUrl.replace(/^https?:\/\//, '').split(':')[0],
    port: parseInt(nodeUrl.split(':').pop() || '8114', 10),
  });
  const indexerUrl = process.env.POOL_INDEXER_URL || null;
  const indexerEndpoint = indexerUrl ? new URL(indexerUrl) : null;
  const indexerRpcClient = indexerEndpoint ? createRpcClient({
    host: indexerEndpoint.hostname,
    port: parseInt(indexerEndpoint.port || '8114', 10),
  }) : null;
  const rpcByUrl = async (url, method, params) => {
    if (indexerUrl && url === indexerUrl) return indexerRpcClient.rpc(method, params);
    return rpcClient.rpc(method, params);
  };

  const metrics = {
    ticks: 0,
    rpc_errors: 0,
    snapshot_errors: 0,
    payout_errors: 0,
    sweep_errors: 0,
    insolvency: 0,
    forfeited_shannons: 0,
    rejected: 0,
  };
  const reconciler = createReconciler({
    db, rpcClient,
    confirmations: parseInt(process.env.POOL_WALLET_CONFIRMATIONS || '20', 10),
    logger: console,
  });

  const { keystore, payoutWorker, sweepWorker, armed } = configurePayout({
    env: process.env,
    db,
    nodeUrl,
    rpcClient,
    logger: console,
  });

  const port = parseInt(process.env.POOL_WALLET_METRICS_PORT || '9102', 10);
  const server = require('node:http').createServer(async (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        build: BUILD_INFO,
        signing: Boolean(keystore),
        armed: Boolean(keystore && armed),
        ...metrics,
      }));
      return;
    }
    if (req.url === '/metrics') {
      let counts;
      try {
        counts = await readReceiptCounts(db);
      } catch (e) {
        // a failed scrape is an honest signal; serving stale or zeroed
        // receipt gauges in its place would be the exact defect this fixes
        console.log('WALLET', `receipt count query failed: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('receipt count query failed\n');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
      res.end(buildMetrics(metrics, counts));
      return;
    }
    res.writeHead(404); res.end();
  }).listen(port, '127.0.0.1', () => console.log(`[WALLET] metrics on http://127.0.0.1:${port}/metrics`));

  console.log(
    `[WALLET] started commit=${BUILD_INFO.commitShort} node=${nodeUrl} ` +
    `signing=${keystore ? 'enabled' : 'disabled'} armed=${Boolean(keystore && armed)}`);

  const runServiceTick = async () => {
    try { await reconciler.tick(); metrics.ticks++; }
    catch (e) { metrics.rpc_errors++; console.log('WALLET', `tick failed: ${e.message}`); }

    await runPayoutPass({ payoutWorker, armed, metrics, logger: console });
    if (payoutWorker) {
      metrics.insolvency = payoutWorker.stats.insolvency;
      metrics.forfeited_shannons = payoutWorker.stats.forfeited_shannons.toString();
      metrics.rejected = payoutWorker.stats.rejected;
    }

    let measuredForSweep = false;
    try {
      if (keystore && indexerUrl) {
        const tip = await rpcClient.rpc('get_tip_header', []);
        await snapshotTreasuryLocks(db, {
          indexerUrl,
          nodeUrl,
          rpc: rpcByUrl,
          tipEpochHex: tip.epoch,
          lock: keystore.lock,
        });
        measuredForSweep = true;
      } else {
        await snapshotTreasuryLocks(db);
      }
    } catch (e) {
      metrics.snapshot_errors++;
      console.log('WALLET', `snapshot failed: ${e.message}`);
    }
    if (measuredForSweep) {
      await runSweepPass({ sweepWorker, armed, metrics, logger: console });
    }
  };

  const intervalMs = parseInt(process.env.POOL_WALLET_TICK_MS || '300000', 10);
  const timer = setInterval(runServiceTick, intervalMs);

  const shutdown = async () => {
    clearInterval(timer);
    server.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  await runServiceTick();
}

if (require.main === module) main().catch(e => { console.error('[WALLET] fatal:', e); process.exit(1); });

module.exports = {
  buildMetrics,
  HELP_BUILD,
  readReceiptCounts,
  isArmed,
  policyDays,
  configurePayout,
  runPayoutPass,
  runSweepPass,
};
