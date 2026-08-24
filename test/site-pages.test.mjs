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
  // at runtime — these pages must contain NO literal policy figure in their
  // prose at all. This is checked structurally, not by phrase-matching: HTML
  // tags (and their attributes — inline styles, viewBox, etc.) are stripped
  // first so markup like width:100% or viewBox="0 0 100 100" can't trip the
  // check, then the remaining text is rejected if it has a digit adjacent to
  // "%", to "CKB", to "epoch"/"epochs", or to "x"/"×" immediately before
  // "network"/"window" (the PPLNS-window phrasing). The "minimum payout"
  // phrase check is a belt-and-braces extra on top of the structural checks,
  // not the primary defense.
  const FORBIDDEN = [
    /\d\s*%|%\s*\d/,
    /\d\s*CKB\b/i,
    /\d\s*epochs?\b|epochs?\s*\d/i,
    /\d\s*[x×]\s*(the\s+)?(network|window)/i,
    /minimum payout[^\n]{0,40}\d/i,
  ];
  for (const p of PAGES) {
    const html = read(p);
    const text = html.replace(/<[^>]*>/g, ' ');
    for (const re of FORBIDDEN) {
      assert.ok(!re.test(text), `${p} appears to hardcode a policy value matching ${re}`);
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
