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

/** A JSON number token without a sign: digits, an optional fraction, an optional exponent. */
const UNSIGNED_NUMBER = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
/** The largest exponent read; an exchange amount never needs more, and the digits stay bounded. */
const MAX_EXPONENT = 1000;

/**
 * Spec v3, decision 4: the exact decimal string of a JSON number's source text, in plain decimal syntax
 * ("12.5", returned as sent) or exponent syntax ("4.6E-9" -> "0.0000000046", "1.5E+3" -> "1500"), by string
 * arithmetic only (never a JS number); null for a negative value or any other syntax ("1e", "-1e-9").
 */
export function numberTextDecimal(text) {
  if (typeof text !== 'string') return null;
  if (DECIMAL.test(text)) return text;
  const match = UNSIGNED_NUMBER.exec(text);
  if (!match || match[3] === undefined) return null;
  const [, whole, fraction = '', exponentText] = match;
  const exponent = Number(exponentText);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > MAX_EXPONENT) return null;
  const digits = whole + fraction;
  const point = whole.length + exponent;
  let plain;
  if (point <= 0) plain = `0.${'0'.repeat(-point)}${digits}`;
  else if (point >= digits.length) plain = digits + '0'.repeat(point - digits.length);
  else plain = `${digits.slice(0, point)}.${digits.slice(point)}`;
  return canonicalDecimal(plain);
}

/**
 * Decision 4 (spec v3): an amount documented as a JSON number (KuCoin futures `maxWithdrawAmount`, MEXC futures
 * `availableBalance` and `cashBalance`), read exactly from its source text on the wire, in plain decimal or
 * exponent syntax (`numberTextDecimal`); it never passes through a JS number. A decimal JSON string is exact as
 * well, unless `numberOnly` (MEXC: a JSON string where a number is documented holds). Anything else (a sign,
 * another type, a missing field, a row whose wire text was not recorded) is a hold.
 */
export function exactWireDecimal(holder, key, field, { numberOnly = false } = {}) {
  const sent = wireType(holder, key);
  if (sent === 'string' && numberOnly) {
    throw unreadable(field, 'a JSON string, not the documented JSON number');
  }
  if (sent === 'string' && typeof holder[key] === 'string' && DECIMAL.test(holder[key])) return holder[key];
  if (sent === 'number') {
    const text = wireNumberText(holder, key);
    const amount = numberTextDecimal(text);
    if (amount !== null) return amount;
    throw unreadable(
      field,
      `the JSON number ${text ?? '(text not recorded)'}, not a non-negative number in decimal or exponent syntax`,
    );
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

/** `text` parsed as a JSON object, or null. */
function jsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The JSON body an exchange answered with, from a ccxt error, or null when there is none: the raw response body
 * http.mjs keeps (`error.responseBody`; ccxt drops it from the message when it matches an error by its text),
 * else the body ccxt put into the message ("<id> <body>" or "<id> <method> <url> <status> <statusText> <body>").
 * Parsed with JSON.parse, so the JSON types are as sent.
 */
export function errorBody(error) {
  if (typeof error?.responseBody === 'string') {
    const raw = jsonObject(error.responseBody);
    if (raw) return raw;
  }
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
 * What a failed account-mode read answered, for its ACCOUNT_MODE_UNKNOWN hold: the exchange's own error code
 * next to its text ("code 40014: Incorrect permissions"), so that a live answer can be diagnosed. `codeKey` and
 * `textKey` name the body's fields (Bybit retCode/retMsg, Gate label/message). A BAD_RESPONSE hold gives its
 * own message; a call without an error body gives the error's name.
 */
export function modeReadFailure(error, { codeKey = 'code', textKey = 'msg' } = {}) {
  if (error?.code === 'BAD_RESPONSE') return error.message;
  const body = errorBody(error);
  const code = codeOf(body, codeKey);
  const text = typeof body?.[textKey] === 'string' ? body[textKey] : null;
  if (code === null && text === null) return error?.name ?? 'error';
  return `${code === null ? 'no code' : `code ${code}`}: ${text ?? '(no text)'}`;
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

/** The slack for the clocks of fundkit and an exchange when another transfer's journaled time is compared. */
export const CLOCK_SLACK_MS = 60_000;

/**
 * The other journaled transfers that may own a history row of `record` (decision 6): `open` (journaled,
 * unknown or pending: not resolved, so possibly moved) with the same accounts and amount; `identified` drops
 * those whose row the exchange marks with their own id (that row is theirs through `claimed`).
 */
export function rivalsOf(record, open = [], identified = () => false) {
  return open.filter(
    (other) =>
      other.from === record.from &&
      other.to === record.to &&
      compareDecimal(other.amount, record.amount) === 0 &&
      !identified(other),
  );
}

const byJournaledTime = (a, b) =>
  Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.transferId < b.transferId ? -1 : 1);

/**
 * Pick the history row of a transfer whose rows do not carry its own id (decision 6). `rows` are already
 * filtered to the transfer's direction, amount and time after its journaled time; a row another journaled
 * transfer holds (`claimed`) is no candidate. `rivals` (rivalsOf) may own a candidate journaled up to
 * CLOCK_SLACK_MS after it. The candidates are evidence only when there are exactly as many as their possible
 * owners (this transfer and those rivals) and they pair up in journaled order (each rival's row not before its
 * journaled time less the slack); this transfer's row is then its place in that pairing, so two transfers never
 * take one row. Otherwise null with `reason`.
 */
export function ownRow(rows, { idOf, timeOf, record, claimed = new Set(), rivals = [] }) {
  const candidates = rows
    .filter((row) => !claimed.has(String(idOf(row))))
    .sort((a, b) => timeOf(a) - timeOf(b) || (String(idOf(a)) < String(idOf(b)) ? -1 : 1));
  if (candidates.length === 0) return { row: null, reason: 'no matching record yet' };
  const latest = timeOf(candidates.at(-1));
  const others = rivals.filter((other) => Date.parse(other.createdAt) - CLOCK_SLACK_MS <= latest);
  const owners = [record, ...others].sort(byJournaledTime);
  const fits = owners.every(
    (owner, i) =>
      owner === record ||
      (i < candidates.length && timeOf(candidates[i]) >= Date.parse(owner.createdAt) - CLOCK_SLACK_MS),
  );
  if (candidates.length === owners.length && fits) return { row: candidates[owners.indexOf(record)] };
  if (others.length === 0) {
    return {
      row: null,
      reason: `${candidates.length} matching records, so fundkit cannot tell which one is this transfer`,
    };
  }
  const records = candidates.length === 1 ? '1 matching record' : `${candidates.length} matching records`;
  return {
    row: null,
    reason:
      `${records} that ${owners.length} journaled transfers of this amount may own (also ` +
      `${others.map((other) => other.transferId).join(', ')}, not resolved yet), so fundkit cannot tell ` +
      'whether one is this transfer',
  };
}
