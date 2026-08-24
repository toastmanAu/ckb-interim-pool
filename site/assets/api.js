/**
 * api.js — fetch wrapper for the public API.
 *
 * The site is hosted separately from the pool precisely so that it stays up
 * when the pool does not. `fill` therefore degrades a panel to 'unavailable'
 * rather than letting one failed request break the page.
 */
import { API_BASE } from './config.js';

const RATE_LIMIT_MESSAGE = 'Rate limited — please wait a moment.';

export async function get(path) {
  const res = await fetch(API_BASE + path, { headers: { 'Accept': 'application/json' } });
  if (res.status === 429) throw new Error(RATE_LIMIT_MESSAGE);
  if (!res.ok) throw new Error(`API returned ${res.status}`);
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

/** Shared page furniture: renders policy facts from the API, never hardcoded. */
export async function policyLine() {
  const p = await get('/api/v1/policy');
  const minCkb = (BigInt(p.minimum_payout_shannons) / 100000000n).toString();
  return `${p.model} · ${p.pplns_window}× network window · fee ${p.fee_bps / 100}% · `
       + `minimum payout ${minCkb} CKB · maturity ${p.maturity}`;
}
