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
  // OK states (green — settled or healthy)
  assert.strictEqual(stateClass('MATURE'), 'ok');
  assert.strictEqual(stateClass('ALLOCATED'), 'ok');
  assert.strictEqual(stateClass('SETTLED_TO_LEDGER'), 'ok');
  assert.strictEqual(stateClass('CONFIRMED'), 'ok');
  assert.strictEqual(stateClass('active'), 'ok');

  // BAD states (red — failed)
  assert.strictEqual(stateClass('ORPHANED'), 'bad');
  assert.strictEqual(stateClass('NODE_REJECTED'), 'bad');
  assert.strictEqual(stateClass('ERROR'), 'bad');

  // In-flight states (pending/amber — not yet settled or failed)
  assert.strictEqual(stateClass('CANDIDATE'), 'pending');
  assert.strictEqual(stateClass('NODE_ACCEPTED'), 'pending');
  assert.strictEqual(stateClass('CANONICAL_IMMATURE'), 'pending');
  assert.strictEqual(stateClass('CREATED'), 'pending');
  assert.strictEqual(stateClass('BUILT'), 'pending');
  assert.strictEqual(stateClass('BROADCAST'), 'pending');
  assert.strictEqual(stateClass('RESERVED'), 'pending');
  assert.strictEqual(stateClass('HELD'), 'pending');

  // Unknown and nullish fall through to pending (safe default)
  assert.strictEqual(stateClass('unknown'), 'pending');
  assert.strictEqual(stateClass(''), 'pending');
  assert.strictEqual(stateClass(null), 'pending');
  assert.strictEqual(stateClass(undefined), 'pending');
});

test('stateBadge: escapes the state it renders', () => {
  assert.strictEqual(stateBadge('<script>'), '<span class="state pending">&lt;script&gt;</span>');
});
