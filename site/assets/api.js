/**
 * api.js — fetch wrapper for the public API.
 *
 * The site is hosted separately from the pool precisely so that it stays up
 * when the pool does not. `fill` therefore degrades a panel to 'unavailable'
 * rather than letting one failed request break the page.
 */
import { API_BASE } from './config.js';

export async function get(path) {
  const res = await fetch(API_BASE + path, { headers: { 'Accept': 'application/json' } });
  if (res.status === 429) throw new Error('Rate limited — please wait a moment.');
  if (!res.ok) throw new Error(`API returned ${res.status}`);
  return res.json();
}

/**
 * Render into `selector` using `loader`, showing a graceful message on failure.
 * `loader` returns an HTML string.
 */
export async function fill(selector, loader) {
  const el = document.querySelector(selector);
  if (!el) return;
  try {
    el.innerHTML = await loader();
  } catch (e) {
    el.innerHTML = `<div class="unavailable">${e.message === 'Failed to fetch'
      ? 'Pool data unavailable right now.' : e.message}</div>`;
  }
}

/** Shared page furniture: renders policy facts from the API, never hardcoded. */
export async function policyLine() {
  const p = await get('/api/v1/policy');
  const minCkb = (BigInt(p.minimum_payout_shannons) / 100000000n).toString();
  return `${p.model} · ${p.pplns_window}× network window · fee ${p.fee_bps / 100}% · `
       + `minimum payout ${minCkb} CKB · maturity ${p.maturity}`;
}
