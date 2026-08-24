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
  assert.strictEqual(stateClass('MATURE'), 'ok');
  assert.strictEqual(stateClass('CONFIRMED'), 'ok');
  assert.strictEqual(stateClass('active'), 'ok');
  assert.strictEqual(stateClass('ORPHANED'), 'bad');
  assert.strictEqual(stateClass('REJECTED'), 'bad');
  assert.strictEqual(stateClass('CREATED'), 'pending');
  // Regression guard: CANONICAL_IMMATURE is a real block state that can still be orphaned
  // It must be 'pending' (amber), not 'ok' (green).
  assert.strictEqual(stateClass('CANONICAL_IMMATURE'), 'pending');
  assert.strictEqual(stateClass('IMMATURE'), 'pending');
  assert.strictEqual(stateClass('NODE_ACCEPTED'), 'pending');
  assert.strictEqual(stateClass('unknown'), 'pending');
});

test('stateBadge: escapes the state it renders', () => {
  assert.strictEqual(stateBadge('<script>'), '<span class="state pending">&lt;script&gt;</span>');
});
