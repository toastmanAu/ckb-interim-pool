import test from 'node:test';
import assert from 'node:assert';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const SITE = join(dirname(fileURLToPath(import.meta.url)), '..', 'site');

// Later tasks append their page here as they are created.
const PAGES = ['index.html', 'start.html', 'stats.html', 'miner.html', 'faq.html', 'terms.html'];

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
  // RENDERED PROSE (what a miner actually reads) at all. This is checked
  // structurally, not by phrase-matching: <script>/<style> element content is
  // stripped first (a JS modulo, a CSS width:100%, a % in a code comment is
  // not a policy claim — scanning code bodies was never the intent), then all
  // remaining tags (and their attributes — inline styles, viewBox, etc.) are
  // stripped so markup can't trip the check either. What's left is prose, and
  // it is rejected if it has a digit adjacent to "%", to "CKB", to
  // "epoch"/"epochs", or to "x"/"×" immediately before "network"/"window"
  // (the PPLNS-window phrasing). The "minimum payout" phrase check is a
  // belt-and-braces extra on top of the structural checks, not the primary
  // defense.
  const FORBIDDEN = [
    /\d\s*%|%\s*\d/,
    /\d\s*CKB\b/i,
    /\d\s*epochs?\b|epochs?\s*\d/i,
    /\d\s*[x×]\s*(the\s+)?(network|window)/i,
    /minimum payout[^\n]{0,40}\d/i,
  ];
  for (const p of PAGES) {
    const html = read(p);
    const text = html
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]*>/g, ' ');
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

test('terms names a custodian and does not ship an unfilled placeholder', () => {
  const html = read('terms.html');
  assert.ok(!/OPERATOR_NAME|TODO|TBD|\[insert/i.test(html),
    'terms.html still contains an unfilled placeholder');
  // The scaffold marks the two operator-supplied values as HTML comments. Those
  // render as nothing at all, so a page shipped with them unfilled looks like a
  // finished legal document naming no custodian — worse than shipping none.
  assert.ok(!/<!--\s*(custodian|jurisdiction)/i.test(html),
    'terms.html still has the unfilled custodian/jurisdiction comment markers');
  assert.match(html, /custodian/i, 'terms must identify who holds miner funds');
});

test('support URL is configured before the site can go public', () => {
  // There is no support channel yet, and LAUNCH_STATE stays 'beta' — the site
  // never invites public miners, so an empty SUPPORT_URL is fine for now. The
  // guard is inverted from a naive "must be non-empty" check: it only fires
  // once someone flips LAUNCH_STATE to 'public' without having configured a
  // real support channel, which is exactly the moment it must be impossible
  // to ship silently.
  const cfg = readFileSync(join(SITE, 'assets', 'config.js'), 'utf8');
  const supportMatch = cfg.match(/SUPPORT_URL\s*=\s*'([^']*)'/);
  const launchMatch = cfg.match(/LAUNCH_STATE\s*=\s*'([^']*)'/);
  assert.ok(supportMatch, 'SUPPORT_URL must be declared in config.js');
  assert.ok(launchMatch, 'LAUNCH_STATE must be declared in config.js');
  if (launchMatch[1] === 'public') {
    assert.notStrictEqual(supportMatch[1], '',
      'LAUNCH_STATE is "public" but SUPPORT_URL is empty — a support channel must be configured before the site can go public');
  }
});

/**
 * A minimal DOM shim — just enough surface for start.html's module script
 * to run headlessly under `node --test`: id-addressed elements with
 * innerHTML/textContent, and a no-op addEventListener. No real network:
 * global fetch is stubbed to reject immediately so `fill('#policy',
 * policyLine)` (which the script fires unawaited) never makes a live
 * request or leaves an open handle.
 */
class FakeElement {
  #html = '';
  set innerHTML(v) { this.#html = String(v); }
  get innerHTML() { return this.#html; }
  set textContent(v) { this.#html = String(v); }
  get textContent() { return this.#html; }
  addEventListener() {}
}

/**
 * Executes start.html's inline `<script type="module">` for real, against
 * the shim above, and returns the concatenated innerHTML of every element
 * the script touched. Rewrites the script's `./assets/*` import specifiers
 * to absolute file:// URLs (a temp copy living outside site/ can't resolve
 * them as relative paths) and drops the rewritten source into a throwaway
 * .mjs file, since Node's dynamic `import()` needs a real resolvable
 * specifier — a data: URL would work too, but a temp file is easier to
 * read back if this ever needs debugging.
 */
async function renderStartHtmlScript() {
  const html = read('start.html');
  const scriptMatch = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'start.html must have an inline module script');
  const assetsDir = join(SITE, 'assets');
  const rewritten = scriptMatch[1].replace(
    /from '\.\/assets\/([^']+)'/g,
    (_, name) => `from ${JSON.stringify(pathToFileURL(join(assetsDir, name)).href)}`,
  );

  const registry = new Map();
  const fakeDocument = {
    querySelector(sel) {
      if (!registry.has(sel)) registry.set(sel, new FakeElement());
      return registry.get(sel);
    },
  };
  const realDocument = globalThis.document;
  const realFetch = globalThis.fetch;
  globalThis.document = fakeDocument;
  globalThis.fetch = () => Promise.reject(new Error('no network in tests'));

  const tmpFile = join(tmpdir(), `start-page-render-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(tmpFile, rewritten);
  try {
    await import(pathToFileURL(tmpFile).href);
    // Let the stubbed-fetch rejection inside fill('#policy', ...) settle
    // before we read the DOM back out, so it doesn't surface later as an
    // unhandled rejection attributed to the wrong test.
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    rmSync(tmpFile, { force: true });
    globalThis.document = realDocument;
    globalThis.fetch = realFetch;
  }
  return [...registry.values()].map((el) => el.innerHTML).join('\n');
}

test('start.html: no region stratum hostname in rendered prose while LAUNCH_STATE is beta', async () => {
  // Mirrors the inverted SUPPORT_URL guard above: this reads config.js's
  // REAL, current LAUNCH_STATE and asserts the invariant that must hold for
  // whichever value it actually is — 'beta' must render no live hostname,
  // 'public' must render the real ones (proving the guard isn't just
  // hiding everything unconditionally). Load-bearing check (see the report
  // for the manual beta<->public round trip that confirmed this actually
  // catches the regression, not just LAUNCH_STATE's own declaration).
  const cfg = readFileSync(join(SITE, 'assets', 'config.js'), 'utf8');
  const launchMatch = cfg.match(/LAUNCH_STATE\s*=\s*'([^']*)'/);
  assert.ok(launchMatch, 'LAUNCH_STATE must be declared in config.js');
  const launchState = launchMatch[1];

  const rendered = await renderStartHtmlScript();
  const REGION_HOSTNAME = /\b[a-z]+\.wyltekpool\.com\b/;

  if (launchState === 'public') {
    assert.match(rendered, REGION_HOSTNAME,
      'LAUNCH_STATE is public — start.html should render real region stratum hostnames');
  } else {
    assert.doesNotMatch(rendered, REGION_HOSTNAME,
      'start.html must not render a region stratum hostname while LAUNCH_STATE is not public — ' +
      'no public stratum port exists yet; tester access is a Tailscale IP');
  }
});
