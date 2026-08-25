'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { resolveBind } = require('../src/api/main.js');

test('resolveBind: defaults to loopback, not 0.0.0.0', () => {
  assert.strictEqual(resolveBind({}), '127.0.0.1');
});

test('resolveBind: honours an explicit bind address', () => {
  assert.strictEqual(resolveBind({ POOL_API_BIND: '10.0.0.2' }), '10.0.0.2');
});

test('resolveBind: treats an empty value as unset', () => {
  assert.strictEqual(resolveBind({ POOL_API_BIND: '' }), '127.0.0.1');
});
