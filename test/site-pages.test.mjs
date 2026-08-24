import test from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const SITE = join(dirname(fileURLToPath(import.meta.url)), '..', 'site');

// Later tasks append their page here as they are created.
const PAGES = ['index.html'];

const read = p => readFileSync(join(SITE, p), 'utf8');

test('every page has a title and the shared navigation', () => {
  for (const p of PAGES) {
    const html = read(p);
    assert.match(html, /<title>[^<]+<\/title>/, `${p} needs a title`);
    for (const target of ['index.html', 'start.html', 'stats.html', 'miner.html', 'faq.html']) {
      assert.ok(html.includes(`href="${target}"`), `${p} must link ${target} in the nav`);
    }
  }
});

test('no page hardcodes a policy number', () => {
  // Fee, minimum payout, PPLNS window and maturity all come from /api/v1/policy
  // at runtime. A pool advertising a fee it does not charge is indistinguishable
  // from fraud, and hardcoding is exactly how that happens.
  const FORBIDDEN = [
    /\b\d+(\.\d+)?\s*%\s*fee/i,
    /fee[^<]{0,20}\b\d+(\.\d+)?\s*%/i,
    /minimum payout[^<]{0,40}\d/i,
    /\b\d{3,}\s*CKB\b/,
  ];
  for (const p of PAGES) {
    const html = read(p);
    for (const re of FORBIDDEN) {
      assert.ok(!re.test(html), `${p} appears to hardcode a policy value matching ${re}`);
    }
  }
});

test('every page loads the shared config', () => {
  for (const p of PAGES) {
    const html = read(p);
    assert.ok(html.includes('assets/config.js') || html.includes('assets/api.js'),
      `${p} must use the shared modules rather than inlining a base URL`);
    assert.ok(!/https?:\/\/api\.wyltekpool\.com/.test(html),
      `${p} must take the API base from config.js, not hardcode it`);
  }
});
