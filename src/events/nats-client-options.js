'use strict';
/**
 * nats-client-options.js — build NATS connection options from environment.
 *
 * Shared by the accounting ingester and deploy/bootstrap-stream.sh so that
 * both reach the mTLS bus the same way. The edge takes its TLS material from
 * its JSON config instead (see events.nats.tls in deploy/edges/*.json).
 *
 * Fails closed: a partially configured client certificate throws rather than
 * connecting without one. On a bus using verify_and_map the NATS username is
 * derived from the client certificate CN, so a silent downgrade would not just
 * weaken transport security — it would drop the identity the server's
 * per-edge permissions are built on.
 */

const DEFAULT_URL = 'nats://127.0.0.1:4223';

function natsOptionsFromEnv(env = process.env, name = 'pool-ingest') {
  const servers = env.POOL_NATS_URL || DEFAULT_URL;
  const ca = env.POOL_NATS_TLS_CA || '';
  const cert = env.POOL_NATS_TLS_CERT || '';
  const key = env.POOL_NATS_TLS_KEY || '';

  if (Boolean(cert) !== Boolean(key)) {
    throw new Error(
      'NATS TLS misconfigured: POOL_NATS_TLS_CERT and POOL_NATS_TLS_KEY must be set together '
      + '(refusing to connect without the client certificate the bus identifies us by)',
    );
  }
  if (!ca && String(servers).startsWith('tls://')) {
    throw new Error(
      'NATS TLS misconfigured: a tls:// bus requires POOL_NATS_TLS_CA to verify the server',
    );
  }

  const opts = { servers, name };
  if (ca) {
    opts.tls = cert ? { caFile: ca, certFile: cert, keyFile: key } : { caFile: ca };
  }
  return opts;
}

module.exports = { natsOptionsFromEnv };
