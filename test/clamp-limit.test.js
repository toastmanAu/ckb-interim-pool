'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { clampLimit } = require('../src/api/clamp-limit.js');

const OPTS = { def: 25, min: 1, max: 100 };

test('clampLimit: missing/undefined uses the default', () => {
  assert.strictEqual(clampLimit(undefined, OPTS), 25);
});

test('clampLimit: empty string uses the default', () => {
  assert.strictEqual(clampLimit('', OPTS), 25);
});

test('clampLimit: non-numeric string uses the default', () => {
  assert.strictEqual(clampLimit('abc', OPTS), 25);
});

test('clampLimit: "0" clamps to min, not the default', () => {
  assert.strictEqual(clampLimit('0', OPTS), 1);
});

test('clampLimit: negative values clamp to min', () => {
  assert.strictEqual(clampLimit('-5', OPTS), 1);
});

test('clampLimit: in-range value passes through unchanged', () => {
  assert.strictEqual(clampLimit('42', OPTS), 42);
});

test('clampLimit: values above max clamp to max', () => {
  assert.strictEqual(clampLimit('9999', OPTS), 100);
});

test('clampLimit: a float-ish string truncates via parseInt, does not fall back to the default', () => {
  assert.strictEqual(clampLimit('25.9', OPTS), 25);
});
