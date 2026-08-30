'use strict';
/**
 * nats-transport-creds.test.js — the credsFile branch must be reachable.
 *
 * nats-transport.js used fs.readFileSync in its credsFile branch without ever
 * requiring node:fs, so any deployment authenticating with a .creds file died
 * on ReferenceError before it ever opened a socket. Nothing exercised that
 * branch, so it stayed broken. This drives the connection far enough to prove
 * the branch executes: pointed at a closed port it must fail on the CONNECTION,
 * not on a missing binding.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNatsTransport } = require('../src/events/nats-transport.js');

test('credsFile branch reaches connect instead of throwing ReferenceError', async () => {
  const credsPath = path.join(os.tmpdir(), `pool-test-${process.pid}.creds`);
  // Shape-valid NATS credentials; content is irrelevant because we never
  // reach a server, but the branch must be able to read the file.
  fs.writeFileSync(credsPath,
    '-----BEGIN NATS USER JWT-----\nnotarealjwt\n------END NATS USER JWT------\n');

  try {
    const transport = createNatsTransport({
      servers: ['nats://127.0.0.1:1'],   // reserved, nothing listens
      credsFile: credsPath,
      logger: { log() {} },
    });

    let err;
    try { await transport.start(); } catch (e) { err = e; }

    assert.ok(err, 'connecting to a closed port must fail');
    assert.ok(
      !/is not defined/.test(err.message),
      `expected a connection failure, got an unresolved binding: ${err.message}`,
    );
  } finally {
    fs.rmSync(credsPath, { force: true });
  }
});
