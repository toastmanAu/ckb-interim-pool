'use strict';
/**
 * nats-client-options.test.js — how the ingester turns environment into
 * NATS connection options.
 *
 * The security-critical property is the third test: a HALF-configured client
 * certificate must abort, not quietly connect without one. On the mTLS bus a
 * silent downgrade would leave the ingester unauthenticated against a server
 * that requires client certs, and the only symptom would be a connection
 * error far from the real cause — or, worse, a working connection to a
 * misconfigured server that does not verify.
 */
const test = require('node:test');
const assert = require('node:assert');
const { natsOptionsFromEnv } = require('../src/events/nats-client-options.js');

test('plain bus: no TLS material yields no tls options', () => {
  const opts = natsOptionsFromEnv({ POOL_NATS_URL: 'nats://127.0.0.1:4223' }, 'pool-ingest');

  assert.strictEqual(opts.servers, 'nats://127.0.0.1:4223');
  assert.strictEqual(opts.name, 'pool-ingest');
  assert.ok(!('tls' in opts), 'tls must be absent when no cert material is configured');
});

test('mTLS: CA, cert and key are passed through as tls options', () => {
  const opts = natsOptionsFromEnv({
    POOL_NATS_URL: 'tls://nats.example:4222',
    POOL_NATS_TLS_CA: '/etc/wyltek-pool/nats-tls/ca.crt',
    POOL_NATS_TLS_CERT: '/etc/wyltek-pool/nats-tls/ingest.crt',
    POOL_NATS_TLS_KEY: '/etc/wyltek-pool/nats-tls/ingest.key',
  }, 'pool-ingest');

  assert.deepStrictEqual(opts.tls, {
    caFile: '/etc/wyltek-pool/nats-tls/ca.crt',
    certFile: '/etc/wyltek-pool/nats-tls/ingest.crt',
    keyFile: '/etc/wyltek-pool/nats-tls/ingest.key',
  });
});

test('half-configured client certificate aborts instead of downgrading', () => {
  assert.throws(
    () => natsOptionsFromEnv({
      POOL_NATS_URL: 'tls://nats.example:4222',
      POOL_NATS_TLS_CA: '/etc/wyltek-pool/nats-tls/ca.crt',
      POOL_NATS_TLS_CERT: '/etc/wyltek-pool/nats-tls/ingest.crt',
      // key deliberately missing
    }, 'pool-ingest'),
    /POOL_NATS_TLS_CERT and POOL_NATS_TLS_KEY must be set together/,
  );

  assert.throws(
    () => natsOptionsFromEnv({
      POOL_NATS_URL: 'tls://nats.example:4222',
      POOL_NATS_TLS_CA: '/etc/wyltek-pool/nats-tls/ca.crt',
      POOL_NATS_TLS_KEY: '/etc/wyltek-pool/nats-tls/ingest.key',
      // cert deliberately missing
    }, 'pool-ingest'),
    /POOL_NATS_TLS_CERT and POOL_NATS_TLS_KEY must be set together/,
  );
});

test('a tls:// bus without any CA is rejected as unverifiable', () => {
  assert.throws(
    () => natsOptionsFromEnv({ POOL_NATS_URL: 'tls://nats.example:4222' }, 'pool-ingest'),
    /POOL_NATS_TLS_CA/,
  );
});
