'use strict';
/**
 * clamp-limit.js — parse and clamp a `?limit=` query parameter.
 *
 * `raw` is untrusted request input, so it is parsed defensively: anything
 * that doesn't parse to a finite number (missing, empty, non-numeric) falls
 * back to `def`. A value that DOES parse — including 0 or a negative number
 * — is a real number that's merely out of range, so it clamps into
 * [min, max] rather than falling back to the default. `?limit=0` therefore
 * clamps to `min`, not `def`: 0 is an out-of-range number, not a missing
 * value.
 */

function clampLimit(raw, { def, min, max }) {
  const parsed = parseInt(raw, 10);
  const n = Number.isFinite(parsed) ? parsed : def;
  return Math.min(Math.max(n, min), max);
}

module.exports = { clampLimit };
