/**
 * api.js — fetch wrapper for the public API.
 *
 * The site is hosted separately from the pool precisely so that it stays up
 * when the pool does not. `fill` therefore degrades a panel to 'unavailable'
 * rather than letting one failed request break the page.
 */
import { API_BASE } from './config.js';
import { esc } from './format.js';

const RATE_LIMIT_MESSAGE = 'Rate limited — please wait a moment.';

export async function get(path) {
  const res = await fetch(API_BASE + path, { headers: { 'Accept': 'application/json' } });
  if (res.status === 429) throw new Error(RATE_LIMIT_MESSAGE);
  if (!res.ok) {
    // Carry the HTTP status on the thrown error so a caller that needs to
    // distinguish "not found" (a legitimate, expected result — e.g. a
    // mistyped or brand-new miner address) from every other failure (a
    // network error, a 5xx, a loader throwing on an unexpected response
    // shape) can do so without re-parsing the message string. fill() below
    // still collapses everything else to one generic message.
    const err = new Error(`API returned ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/**
 * Render into `selector` using `loader`, showing a graceful message on failure.
 * `loader` returns an HTML string.
 *
 * Only the rate-limit case gets its own specific text; every other failure —
 * a network error, a non-OK response, or a loader throwing on an unexpected
 * response shape (e.g. a missing field) — shows the same generic message
 * rather than surfacing a raw JS error string to the visitor.
 */
export async function fill(selector, loader) {
  const el = document.querySelector(selector);
  if (!el) return;
  try {
    el.innerHTML = await loader();
  } catch (e) {
    const message = e.message === RATE_LIMIT_MESSAGE ? e.message : 'Pool data unavailable right now.';
    el.innerHTML = `<div class="unavailable">${message}</div>`;
  }
}

/**
 * Shared page furniture: renders policy facts from the API, never hardcoded.
 *
 * Self-escaping, like card() in the pages that use it: every interpolated
 * API field goes through esc() here, so callers pass the result straight to
 * `fill()` without wrapping it in esc() again — wrapping it a second time
 * at the call site would double-escape it (turning a literal "&" the API
 * ever returned into "&amp;amp;"), and skipping the internal escape here
 * while relying on the caller was exactly the gap: four call sites had to
 * remember to do it, and only luck (no field here currently contains HTML
 * metacharacters) kept that safe until now.
 */
export async function policyLine() {
  const p = await get('/api/v1/policy');
  const minCkb = (BigInt(p.minimum_payout_shannons) / 100000000n).toString();
  return `${esc(p.model)} · ${esc(p.pplns_window)}× network window · fee ${esc(p.fee_bps / 100)}% · `
       + `minimum payout ${esc(minCkb)} CKB · maturity ${esc(p.maturity)}`;
}
