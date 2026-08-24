/**
 * format.js — display helpers for the public site.
 *
 * ESM because the browser loads this directly with <script type="module">;
 * the site has no build step. Pure functions only, so `node --test` can
 * cover them without a DOM.
 */

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ESCAPES[c]);
}

/** Shannons (string | bigint | number) to a 2-decimal CKB display string. */
export function ckb(shannons) {
  const n = BigInt(shannons || 0);
  const whole = n / 100000000n;
  const frac = (n % 100000000n).toString().padStart(8, '0').slice(0, 2);
  return `${whole.toString()}.${frac}`;
}

const UNITS = [
  [1e15, 'PH/s'], [1e12, 'TH/s'], [1e9, 'GH/s'], [1e6, 'MH/s'], [1e3, 'kH/s'],
];

/** Work units per second to a scaled hashrate string. */
export function hashrate(workPerSecond) {
  const n = Number(workPerSecond || 0);
  for (const [scale, unit] of UNITS) {
    if (n >= scale) return `${(n / scale).toFixed(2)} ${unit}`;
  }
  return `${Math.round(n)} H/s`;
}

export function ts(iso) {
  return iso ? new Date(iso).toLocaleString() : '—';
}

// State membership derived from:
// - db/migrations/001-init.sql: schema defaults for blocks.state, payout_batches.state, payout_items.state
// - src/**/*.js: every UPDATE ... SET state = '...' literal in block-tracker, payout-worker, etc.
// When re-deriving, grep src/ for state assignments and check migration defaults.
const OK_STATES = new Set(['MATURE', 'ALLOCATED', 'SETTLED_TO_LEDGER', 'CONFIRMED', 'active']);
const BAD_STATES = new Set(['ORPHANED', 'NODE_REJECTED', 'ERROR']);

export function stateClass(s) {
  if (OK_STATES.has(s)) return 'ok';
  if (BAD_STATES.has(s)) return 'bad';
  return 'pending';
}

export function stateBadge(s) {
  return `<span class="state ${stateClass(s)}">${esc(s)}</span>`;
}
