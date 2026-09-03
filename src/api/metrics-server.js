'use strict';
/**
 * metrics-server.js — pool-api's operational metrics, on their own port.
 *
 * pool-api was the last service deploy/check-stale.sh could not see: the
 * public server exposes only /health and /ready, neither of which says which
 * commit the process loaded, so a silently failed api deploy left nothing to
 * detect it (incident 2026-08-14 is what that check exists for).
 *
 * Why a separate port rather than a /metrics route on the public server:
 * once POOL_EDGE_SECRET is set, EVERY request to :8083 must carry a matching
 * X-Pool-Edge header, so check-stale.sh would start getting 403 at exactly
 * the moment the site goes public. The gate cannot be relaxed for loopback
 * either — cloudflared reaches the origin over loopback too, so that
 * exemption would reopen the public-hostname bypass the secret closes (see
 * the note at the top of src/api/main.js). ingest (:9101) and the wallet
 * (:9102) already run metrics on their own loopback ports; this follows them,
 * and the tunnel forwards only :8083.
 */

const http = require('node:http');
const { buildInfoMetricLines } = require('../common/build-info.js');

/**
 * Deliberately a constant, not configurable. This port carries no
 * authentication; the public surface is the separately-bound :8083.
 */
const METRICS_BIND = '127.0.0.1';
const DEFAULT_METRICS_PORT = 9103;

function metricsBody() {
  return buildInfoMetricLines().join('\n') + '\n';
}

function createMetricsServer() {
  return http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
      res.end(metricsBody());
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
}

module.exports = { createMetricsServer, metricsBody, METRICS_BIND, DEFAULT_METRICS_PORT };
