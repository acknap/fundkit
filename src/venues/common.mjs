// Helpers shared by the exchange adapters. Every failed check is a hold with the exact reason.

import { hold } from '../errors.mjs';

export const COIN = 'USDT';
export const DECIMAL = /^\d+(?:\.\d+)?$/;

export function only(rows, what) {
  if (rows.length === 0) throw hold('NETWORK_NOT_LISTED', `no ${what}`);
  if (rows.length > 1) {
    throw hold('AMBIGUOUS_ROWS', `${rows.length} rows for ${what}; exactly one is required`);
  }
  return rows[0];
}

/** Whether an exchange's contract string names the table's token (full address or its suffix). */
export function contractMatches(network, value) {
  if (typeof value !== 'string' || value.length < 6) return false;
  return network.usdt.toLowerCase().endsWith(value.toLowerCase());
}

/**
 * Why an exchange-supplied amount cannot be used in a comparison, or null. Only a decimal string
 * as the exchange sent it is exact: a JSON number has already been converted to a binary float
 * when the response was parsed (0.5000000000000000001 arrives as 0.5), so it is never converted
 * back; an exponent form or any other string is not a plain decimal.
 */
function amountProblem(raw) {
  if (typeof raw === 'number') {
    return `a JSON number (${JSON.stringify(raw)}), not a decimal string, so its exact value may have been lost when the response was parsed`;
  }
  if (typeof raw !== 'string') return `${JSON.stringify(raw)}, not a decimal string`;
  if (!DECIMAL.test(raw)) return `${JSON.stringify(raw)}, not a plain decimal string`;
  return null;
}

/**
 * The deposit minimum from one healthy network row: published (an exact nonnegative decimal
 * string, "0" included), unknown when the row has no such field, a hold when the field is
 * anything but a decimal string (a JSON number included).
 */
export function minimumFrom(row, field, { venue, network }) {
  if (!Object.hasOwn(row, 'depositMin') || row.depositMin === undefined) {
    return { known: false, value: null, field };
  }
  const problem = amountProblem(row.depositMin);
  if (problem) {
    throw hold(
      'DEPOSIT_MINIMUM_UNREADABLE',
      `${venue} ${field} for USDT on ${network.label} is ${problem}; fundkit does not guess a minimum, so it holds`,
    );
  }
  return { known: true, value: row.depositMin, field };
}

/**
 * An exact decimal field of undocumented meaning (Binance `depositDust`): null when absent
 * (undefined or null), {value, field} when it is an exact nonnegative decimal string, a hold
 * otherwise (a JSON number included).
 */
export function thresholdFrom(raw, field, { venue, network, code }) {
  if (raw === undefined || raw === null) return null;
  const problem = amountProblem(raw);
  if (problem) {
    throw hold(
      code,
      `${venue} ${field} for USDT on ${network.label} is ${problem}, so the network row is not healthy`,
    );
  }
  return { value: raw, field };
}

/** A tag/memo value read from an exchange: null when empty, a hold when one is required. */
export function noMemo(raw, { venue, field, network }) {
  if (raw === undefined || raw === null || raw === '') return null;
  throw hold(
    'MEMO_REQUIRED',
    `${venue} requires a memo/tag (${field}) for USDT deposits on ${network.label}; fundkit sends none, so it holds`,
  );
}

/** A transaction hash without surrounding spaces, without a 0x prefix, lower case; '' if not a string. */
function bareHash(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim().toLowerCase();
  return text.startsWith('0x') ? text.slice(2) : text;
}

/** Whether two transaction hashes are equal: case-insensitive, `0x` optional on either side. */
export function sameHash(a, b) {
  const left = bareHash(a);
  return left.length > 0 && left === bareHash(b);
}

const DAY_MS = 24 * 60 * 60_000;
/** How far before the plan's creation a deposit lookup starts (clock skew between us and the exchange). */
export const LOOKUP_MARGIN_MS = 10 * 60_000;

/**
 * The time window of a deposit-history query: from `since` (ms) to `since` plus just under the
 * API's maximum interval, never past now. Without `since`, no window (the API default applies).
 */
export function lookupWindow(since, maxDays, now = Date.now()) {
  if (!Number.isFinite(since)) return {};
  const startTime = Math.max(0, Math.floor(since));
  const endTime = Math.max(startTime, Math.min(startTime + maxDays * DAY_MS - 60_000, now));
  return { startTime, endTime };
}

export function nowIso() {
  return new Date().toISOString();
}
