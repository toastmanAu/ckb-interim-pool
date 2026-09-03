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
 *
 * NOTE: once `POOL_EDGE_SECRET` is set, EVERY request to this server --
 * including `/` (the operator dashboard) and `/health` -- must carry a
 * matching `X-Pool-Edge` header. `tailscale serve` cannot inject one, so
 * browser access to the dashboard stops working and operator checks become
 * `curl -H 'X-Pool-Edge: <secret>' ...`. Do NOT "fix" that by exempting
 * loopback: cloudflared connects over loopback too, so the exemption would
 * reopen the public-hostname bypass the secret exists to close.
 */

const { createDb } = require('../accounting/db.js');
const { createApiServer } = require('./api-server.js');
const { createMetricsServer, METRICS_BIND, DEFAULT_METRICS_PORT } = require('./metrics-server.js');

const DEFAULT_STATEMENT_TIMEOUT_MS = 5000;

/**
 * Parse the statement-timeout override. An unset, unparseable, or
 * non-positive value falls back to the default rather than silently
 * disabling the timeout — a public-facing API must fail closed here, not
 * open onto unbounded queries.
 */
function parseStatementTimeoutMs(raw) {
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_STATEMENT_TIMEOUT_MS;
}

/** Bind address for the public API. Loopback unless explicitly overridden. */
function resolveBind(env) {
  const v = (env && env.POOL_API_BIND) || '';
  return v !== '' ? v : '127.0.0.1';
}

async function main() {
  const db = createDb(process.env.POOL_DB_URL || 'postgres://pool:pooltest@127.0.0.1:5433/pooltest',
    { statementTimeoutMs: parseStatementTimeoutMs(process.env.POOL_API_STATEMENT_TIMEOUT_MS) });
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

  // Separate loopback port: the public server above gates on X-Pool-Edge once
  // POOL_EDGE_SECRET is set, which would lock check-stale.sh out. See
  // src/api/metrics-server.js.
  const metricsPort = parseInt(process.env.POOL_API_METRICS_PORT || String(DEFAULT_METRICS_PORT), 10);
  createMetricsServer().listen(metricsPort, METRICS_BIND, () => {
    console.log(`[API] metrics on http://${METRICS_BIND}:${metricsPort}/metrics`);
  });
}

if (require.main === module) {
  main().catch(e => { console.error('[API] fatal:', e); process.exit(1); });
}

module.exports = { resolveBind, main };
