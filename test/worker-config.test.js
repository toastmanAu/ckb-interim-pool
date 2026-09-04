'use strict';
/**
 * worker-config.test.js — worker/wrangler.toml deployment shape.
 *
 * 2026-09-04: the Worker deployed cleanly, reported its route as
 * `api.wyltekpool.com/* (zone name: wyltekpool.com)`, and was completely
 * unreachable — the hostname had no DNS record, so nothing ever arrived at the
 * route to be matched. curl returned no response at all, not an error page.
 *
 * A bare `routes` entry registers a PATTERN; it does not create DNS. A
 * `custom_domain` entry makes Cloudflare create and manage the record too.
 * Nothing in a successful `wrangler deploy` distinguishes the two, which is
 * what made this fail silently.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const TOML = path.join(__dirname, '..', 'worker', 'wrangler.toml');
const toml = () => fs.readFileSync(TOML, 'utf8');

function routeEntries() {
  const block = /routes\s*=\s*\[([\s\S]*?)\]/.exec(toml());
  assert.ok(block, 'routes array not found');
  return block[1].split('\n').filter(l => l.includes('pattern'));
}

test('every route creates its own DNS record', () => {
  for (const entry of routeEntries()) {
    assert.match(entry, /custom_domain\s*=\s*true/,
      `route without custom_domain: ${entry.trim()}\n` +
      'A plain routes entry needs a DNS record created separately; without one ' +
      'the deploy succeeds, reports the route, and the hostname does not resolve.',
    );
  }
});

test('custom_domain patterns carry no path', () => {
  for (const entry of routeEntries()) {
    const m = /pattern\s*=\s*"([^"]+)"/.exec(entry);
    assert.ok(m, `no pattern in: ${entry}`);
    assert.doesNotMatch(m[1], /[/*]/,
      `custom_domain routes are a hostname only — "${m[1]}" has a path or wildcard`);
  }
});

test('the origin base still points at the tunnel hostname, not the public API', () => {
  const m = /ORIGIN_BASE\s*=\s*"([^"]+)"/.exec(toml());

  assert.ok(m, 'ORIGIN_BASE not found');
  assert.strictEqual(m[1], 'https://origin-api.wyltekpool.com',
    'pointing ORIGIN_BASE at the public hostname would make the Worker fetch itself',
  );
});
