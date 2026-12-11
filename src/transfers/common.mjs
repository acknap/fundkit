// Rules shared by the transfer adapters (Phase B): how amounts are read (decision 3 and 4), how an
// exchange answer becomes an outcome (decision 6), and the transfer directions.

import { compareDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import { DECIMAL, typeProblem } from '../venues/common.mjs';
import { wireNumberText, wireType } from '../venues/wire.mjs';

export const DIRECTIONS = Object.freeze(['to_trading', 'to_deposit']);
/** Decimals kept where an exchange documents no transfer precision (decision 3). */
export const DEFAULT_PRECISION = 8;
/** The outcome states of a transfer (decision 6). */
export const OUTCOMES = Object.freeze(['done', 'pending', 'refused', 'unknown']);

const NOTHING_MOVED = 'Nothing was moved.';

/** A hold for an amount fundkit cannot read exactly: nothing is moved. */
function unreadable(field, why) {
  return hold(
    'TRANSFER_AVAILABLE_UNREADABLE',
    `${field} is ${why}, so fundkit cannot tell how much can be moved; ${NOTHING_MOVED.toLowerCase()}`,
  );
}

/**
 * An exchange amount that must be a decimal string sent as a JSON string (AGENTS.md): the string, or a
 * TRANSFER_AVAILABLE_UNREADABLE hold naming `field`. `blankZero`: an absent field means zero (an exchange
 * that documents that it lists only non-zero balances).
 */
export function decimalField(row, key, field, { tracked = false, blankZero = false } = {}) {
  if (blankZero && (row === undefined || row === null)) return '0';
  const problem = typeProblem(row, key, 'string', { tracked });
  if (problem) throw unreadable(field, problem);
  if (!DECIMAL.test(row[key])) {
    throw unreadable(field, `${JSON.stringify(row[key])}, not a plain decimal string`);
  }
  return row[key];
}

/**
 * Decision 4: an amount documented as a JSON number (KuCoin futures `maxWithdrawAmount`, MEXC futures
 * `availableBalance` and `cashBalance`), read exactly from its source text on the wire, only in plain decimal
 * syntax (digits, optionally one fraction); it never passes through a JS number. A decimal JSON string is
 * exact as well, unless `numberOnly` (MEXC: a JSON string where a number is documented holds). Anything else
 * (an exponent, a sign, another type, a missing field, a row whose wire text was not recorded) is a hold.
 */
export function exactWireDecimal(holder, key, field, { numberOnly = false } = {}) {
  const sent = wireType(holder, key);
  if (sent === 'string' && numberOnly) {
    throw unreadable(field, 'a JSON string, not the documented JSON number');
  }
  if (sent === 'string' && typeof holder[key] === 'string' && DECIMAL.test(holder[key])) return holder[key];
  if (sent === 'number') {
    const text = wireNumberText(holder, key);
    if (typeof text === 'string' && DECIMAL.test(text)) return text;
    throw unreadable(field, `the JSON number ${text ?? '(text not recorded)'}, not in plain decimal syntax`);
  }
  if (sent === undefined) throw unreadable(field, 'of unknown wire text (the response was not recorded)');
  throw unreadable(field, sent === 'absent' ? 'missing' : `a JSON ${sent}, not a decimal number`);
}

/** `amount` without trailing fractional zeros ("1.50" -> "1.5", "2.000" -> "2"). */
export function canonicalDecimal(amount) {
  if (!amount.includes('.')) return amount.replace(/^0+(?=\d)/, '');
  const [whole, fraction] = amount.split('.');
  const kept = fraction.replace(/0+$/, '');
  const head = whole.replace(/^0+(?=\d)/, '');
  return kept ? `${head}.${kept}` : head;
}

/** `amount` cut (never rounded up) to `decimals` fractional digits, canonical. */
export function truncateDecimal(amount, decimals) {
  const [whole, fraction = ''] = amount.split('.');
  return canonicalDecimal(decimals > 0 ? `${whole}.${fraction.slice(0, decimals).padEnd(1, '0')}` : whole);
}

/** The number of significant fractional digits of a decimal string. */
export function decimalPlaces(amount) {
  const fraction = canonicalDecimal(amount).split('.')[1] ?? '';
  return fraction.length;
}

/** The smaller of two decimal strings. */
export function minDecimal(a, b) {
  return compareDecimal(a, b) <= 0 ? a : b;
}

export function isZero(amount) {
  return /^0+(?:\.0+)?$/.test(amount);
}

/**
 * The JSON body an exchange answered with, from a ccxt error (ccxt puts the response text into the
 * message: "<id> <body>" or "<id> <method> <url> <status> <statusText> <body>"), or null when there is none.
 * Parsed with JSON.parse, so the JSON types are as sent.
 */
export function errorBody(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  for (let start = message.indexOf('{'); start !== -1; start = message.indexOf('{', start + 1)) {
    try {
      const parsed = JSON.parse(message.slice(start));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // not the body yet
    }
  }
  return null;
}

/** The value of `body[key]` as a code string ("131212", "-5002"), or null when it is not a code. */
export function codeOf(body, key) {
  const value = body?.[key];
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  if (typeof value === 'string' && /^-?\w+$/.test(value)) return value;
  return null;
}

/**
 * The outcome of a failed exchange call by the exchange's documented codes (decision 6): `codes` maps
 * a code to {state: 'refused' | 'pending', text, permission?}. A documented permission refusal is
 * `refused` with TRANSFER_PERMISSION_MISSING; another documented refusal is `refused`; a documented
 * pending code is `pending`; anything else (a lost response, an undocumented code, no body) is
 * `unknown`. `code`: the code read from the error body (null when none).
 */
export function failedOutcome(label, code, codes, error) {
  const known = code !== null && Object.hasOwn(codes, code) ? codes[code] : null;
  if (known?.state === 'refused') {
    return {
      state: 'refused',
      exchangeCode: code,
      exchangeText: known.text,
      ...(known.permission ? { error: 'TRANSFER_PERMISSION_MISSING', permission: known.permission } : {}),
    };
  }
  if (known?.state === 'pending') return { state: 'pending', exchangeCode: code, exchangeText: known.text };
  return {
    state: 'unknown',
    ...(code === null ? {} : { exchangeCode: code }),
    exchangeText:
      code === null
        ? `no documented answer from ${label} (${error?.name ?? 'error'})`
        : `${label} answered the undocumented code ${code}`,
  };
}

/**
 * Pick the one history row of a transfer without a client id (decision 6): `rows` already filtered to
 * the transfer's direction, amount and time after the journaled time; rows whose exchange id another
 * journaled transfer holds (`claimed`) are not candidates. One candidate: that row; none or several:
 * null with `reason`.
 */
export function oneCandidate(rows, idOf, claimed = new Set()) {
  const candidates = rows.filter((row) => !claimed.has(String(idOf(row))));
  if (candidates.length === 1) return { row: candidates[0] };
  return {
    row: null,
    reason:
      candidates.length === 0
        ? 'no matching record yet'
        : `${candidates.length} matching records, so fundkit cannot tell which one is this transfer`,
  };
}
