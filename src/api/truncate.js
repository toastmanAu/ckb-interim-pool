'use strict';
/**
 * truncate.js — public-feed address truncation.
 *
 * Applied at the ORIGIN, never in the proxy or the browser: the pool-wide
 * feeds must not be able to leak a complete customer address list even if the
 * Worker in front of them is bypassed or misconfigured.
 *
 * 6 leading + 6 trailing characters. Every CKB address starts `ckb1q`, so the
 * leading characters are for human recognisability only; the trailing six
 * (~30 bits of base32) are what keep distinct miners distinguishable on a
 * leaderboard without collisions.
 */

const KEEP_LEADING = 6;
const KEEP_TRAILING = 6;
const ELLIPSIS = '…';

function truncateAddress(addr) {
  if (addr === null || addr === undefined) return '';
  const s = String(addr);
  if (s.length <= KEEP_LEADING + KEEP_TRAILING) return s;
  return s.slice(0, KEEP_LEADING) + ELLIPSIS + s.slice(-KEEP_TRAILING);
}

module.exports = { truncateAddress, KEEP_LEADING, KEEP_TRAILING };
