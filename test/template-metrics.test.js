'use strict';
/**
 * template-metrics.test.js — how long the CKB node takes to answer
 * get_block_template, as a metric.
 *
 * Why: on 2026-09-01 the node at .105 was answering ~30% of ALL rpc calls in
 * over a second, with get_block_template observed at 13.3s against an 8s
 * timeout. The only trace was 146 "RPC timeout" log lines a day — a count of
 * the calls that fell off the end, with no visibility into the distribution
 * underneath it, and nothing to correlate against orphaned blocks. A timeout
 * means miners keep working the old parent, and CKB's block time is ~8-10s, so
 * one stall can span a whole block interval.
 */

const test = require('node:test');
const assert = require('node:assert');

const { createTemplateService } = require('../src/edge/template-service.js');
const { createMetrics } = require('../src/common/metrics.js');
const merkle = require('../src/mining/ckb-merkle.js');

const fixture = require('./fixtures/mainnet-multitx-5.json');

function template(workId = '0x1') {
  const h = fixture.header;
  return {
    version: h.version,
    compact_target: h.compact_target,
    current_time: h.timestamp,
    number: h.number,
    epoch: h.epoch,
    parent_hash: h.parent_hash,
    dao: h.dao,
    work_id: workId,
    cellbase: { hash: fixture.transactions[0].hash, data: fixture.transactions[0] },
    transactions: fixture.transactions.slice(1).map(tx => ({ hash: tx.hash, data: tx })),
    proposals: fixture.proposals,
    uncles: fixture.uncles.map(u => ({ hash: u.header.hash, header: u.header, proposals: u.proposals })),
    extension: fixture.extension,
  };
}

function config({ slowFetchMs } = {}) {
  return {
    edge: { id: 'test-edge-01' },
    bootId: 'aabbccdd00112233445566778899eef0',
    node: { host: '127.0.0.1', port: 0, pollMs: 250, timeoutMs: 2000, slowFetchMs },
  };
}

/** rpcClient stand-in: the node's answer, however long it takes. */
function fakeRpc({ delayMs = 0, fail = false } = {}) {
  let n = 0;
  return {
    async rpc() {
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
      if (fail) throw new Error('RPC timeout: get_block_template');
      return template('0x' + (++n).toString(16));
    },
  };
}

function service(rpcClient, cfg = config()) {
  const metrics = createMetrics();
  const svc = createTemplateService({
    config: cfg, rpcClient, metrics, logger: { log: () => {} },
  });
  return { svc, metrics };
}

test('records one fetch attempt and its latency', async () => {
  const { svc, metrics } = service(fakeRpc());

  await svc.fetchTemplate();

  assert.strictEqual(metrics.counters.get('template_fetch_total'), 1);
  assert.ok(metrics.gauges.has('template_fetch_ms_last'), 'latency of the last fetch is recorded');
  assert.ok(metrics.gauges.get('template_fetch_ms_last') >= 0);
});

test('counts a fetch slower than the threshold', async () => {
  const { svc, metrics } = service(fakeRpc({ delayMs: 60 }), config({ slowFetchMs: 20 }));

  await svc.fetchTemplate();

  assert.strictEqual(metrics.counters.get('template_fetch_slow_total'), 1);
  assert.ok(metrics.gauges.get('template_fetch_ms_last') >= 60);
});

test('a fetch under the threshold is not counted as slow', async () => {
  const { svc, metrics } = service(fakeRpc(), config({ slowFetchMs: 1000 }));

  await svc.fetchTemplate();

  assert.strictEqual(metrics.counters.get('template_fetch_slow_total'), undefined,
    'the slow counter must stay absent rather than counting every fetch');
});

// A timeout is the measurement that matters most, so it must not be the one
// case that goes unrecorded — 146 a day was all we had, with no latency behind it.
test('a failed fetch is counted and still records how long the node took', async () => {
  const { svc, metrics } = service(fakeRpc({ delayMs: 30, fail: true }), config({ slowFetchMs: 20 }));

  await svc.fetchTemplate();

  assert.strictEqual(metrics.counters.get('template_fetch_failed_total'), 1);
  assert.strictEqual(metrics.counters.get('template_fetch_total'), 1,
    'a failure is still an attempt');
  assert.ok(metrics.gauges.get('template_fetch_ms_last') >= 30,
    'the time spent waiting is the whole point of measuring a timeout');
});

test('the max gauge is a high-water mark, not the latest value', async () => {
  const slow = fakeRpc({ delayMs: 60 });
  const { svc, metrics } = service(slow, config({ slowFetchMs: 20 }));
  await svc.fetchTemplate();
  const peak = metrics.gauges.get('template_fetch_ms_max');

  // second fetch is fast — the peak must survive it
  slow.rpc = async () => template('0xff');
  await svc.fetchTemplate();

  assert.ok(peak >= 60, 'peak captured the slow fetch');
  assert.strictEqual(metrics.gauges.get('template_fetch_ms_max'), peak,
    'a fast fetch must not erase the worst observation');
  assert.ok(metrics.gauges.get('template_fetch_ms_last') < peak, 'last tracks the latest');
});

test('works without a metrics sink (the service stays usable standalone)', async () => {
  const svc = createTemplateService({
    config: config(), rpcClient: fakeRpc(), logger: { log: () => {} },
  });

  await assert.doesNotReject(() => svc.fetchTemplate());
});

// merkle is imported to keep the fixture honest: if the shape below stops being
// a valid template, this fails here rather than as a confusing metrics failure.
test('the fixture used above is a template the edge can actually process', () => {
  assert.ok(merkle.templateToHeaderFields(template()));
});
