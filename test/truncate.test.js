'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { truncateAddress } = require('../src/api/truncate.js');

const ADDR = 'ckb1qyqt8xaupvm8837nv3gtc9x0ekkj64vud3jqfwyw5v';

test('truncateAddress: keeps 6 leading and 6 trailing characters', () => {
  assert.strictEqual(truncateAddress(ADDR), 'ckb1qy…fwyw5v');
});

test('truncateAddress: never returns the full address', () => {
  const out = truncateAddress(ADDR);
  assert.ok(out.length < ADDR.length, 'truncated output must be shorter');
  assert.ok(!out.includes(ADDR.slice(6, -6)), 'must not leak the middle');
});

test('truncateAddress: handles empty and nullish input', () => {
  assert.strictEqual(truncateAddress(''), '');
  assert.strictEqual(truncateAddress(null), '');
  assert.strictEqual(truncateAddress(undefined), '');
});

test('truncateAddress: leaves short strings that cannot be truncated', () => {
  // 12 chars or fewer would gain nothing from a 6+6 split
  assert.strictEqual(truncateAddress('ckb1qyqt8xau'), 'ckb1qyqt8xau');
});

test('truncateAddress: coerces non-string input rather than throwing', () => {
  assert.strictEqual(truncateAddress(12345), '12345');
});
