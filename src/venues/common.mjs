// Helpers shared by the exchange adapters. Every failed check is a hold with the exact reason.

import { hold } from '../errors.mjs';
import { wireIntegerSyntax, wireType } from './wire.mjs';

export const COIN = 'USDT';
export const DECIMAL = /^\d+(?:\.\d+)?$/;
/** An integer-documented code sent as a JSON string: decimal digits only. */
const DIGITS = /^\d+$/;

export function only(rows, what) {
  if (rows.length === 0) throw hold('NETWORK_NOT_LISTED', `no ${what}`);
  if (rows.length > 1) {
    throw hold('AMBIGUOUS_ROWS', `${rows.length} rows for ${what}; exactly one is required`);
  }
  return rows[0];
}

/**
 * Whether `row[key]`, an exchange's contract string, names the table's token: the full address,
 * case-insensitive (follow-ups, decision 13). `suffix`: a documented suffix of at least 6
 * characters matches too (OKX `ctAddr`; Bybit's address row, which documents only the last 6
 * characters). It must have been a JSON string on the wire: a JSON number re-quoted by ccxt (for
 * example 3197955, whose digits end the BSC USDT contract) never matches.
 */
export function contractMatches(network, row, key, { tracked = false, suffix = false } = {}) {
  const value = row?.[key];
  if (typeProblem(row, key, 'string', { tracked }) !== null) return false;
  if (typeof value !== 'string' || value.length < 6) return false;
  const usdt = network.usdt.toLowerCase();
  return suffix ? usdt.endsWith(value.toLowerCase()) : usdt === value.toLowerCase();
}

/** `field` named with the exchange once: field labels usually start with the exchange already. */
function withVenue(venue, field) {
  return field.startsWith(`${venue} `) ? field : `${venue} ${field}`;
}

/**
 * `value` as an array of rows (JSON objects), or a BAD_RESPONSE hold naming `what`. A missing or
 * malformed list is never read as an empty one.
 */
export function rowsOf(value, what) {
  if (
    !Array.isArray(value) ||
    value.some((row) => row === null || typeof row !== 'object' || Array.isArray(row))
  ) {
    throw hold(
      'BAD_RESPONSE',
      `${what} is ${value === undefined ? 'missing' : 'not a list of rows'}; fundkit does not read it as empty`,
    );
  }
  return value;
}

/** A BAD_RESPONSE hold when a decided field of an exchange row is not of its documented JSON type. */
export function requireType(row, key, documented, { tracked = false, optional = false, what }) {
  const problem = typeProblem(row, key, documented, { tracked, optional });
  if (problem) throw hold('BAD_RESPONSE', `${what} ${key} is ${problem}, so fundkit does not use the record`);
}

/**
 * Why an exchange-supplied amount cannot be used, or null. Only a decimal string as the exchange
 * sent it is exact. A JSON number is refused whatever ccxt made of it: JSON.parse turns it into a
 * binary float (0.5000000000000000001 arrives as 0.5), and ccxt may turn it into a string (see
 * wire.mjs), so the wire type is checked first (`wire`: wireType of the field, undefined when the
 * row comes from an untracked client). `tracked`: the row must come from a tracked response.
 */
function amountProblem(raw, wire, tracked) {
  if (tracked && wire === undefined) {
    return `${JSON.stringify(raw ?? null)} of unknown JSON type (the response was not recorded), so it is not used`;
  }
  if (wire === 'number' || typeof raw === 'number') {
    const seen =
      typeof raw === 'number' ? JSON.stringify(raw) : `${JSON.stringify(raw)} after ccxt parsed it`;
    return `a JSON number (${seen}), not a decimal string, so its exact value may have been lost when the response was parsed`;
  }
  if (typeof raw !== 'string') return `${JSON.stringify(raw ?? null)}, not a decimal string`;
  if (!DECIMAL.test(raw)) return `${JSON.stringify(raw)}, not a plain decimal string`;
  return null;
}

/** The JSON type of a JavaScript value as JSON.parse gives it ('absent' for undefined). */
function jsonKind(value) {
  if (value === undefined) return 'absent';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * The JSON type `row[key]` had on the wire: as recorded for a tracked response (wire.mjs; ccxt may
 * have turned a number into a string since), 'unrecorded' when a tracked client's row has no
 * record, else (an untracked test fake, which never re-quotes) the type of the value itself.
 */
export function sentType(row, key, tracked) {
  const wire = wireType(row, key);
  if (wire !== undefined) return wire;
  if (tracked) return 'unrecorded';
  return jsonKind(row?.[key]);
}

const IN_WORDS = {
  string: 'a JSON string',
  number: 'a JSON number',
  boolean: 'a JSON boolean',
  null: 'JSON null',
  object: 'a JSON object',
  array: 'a JSON array',
  absent: 'missing',
  unrecorded: 'of unknown JSON type (the response was not recorded)',
};

/**
 * Why `row[key]` is not of its documented JSON type, or null. `documented`: 'string', 'boolean' or
 * 'integer'. An integer-documented code reads as a JSON number without fraction or exponent (ccxt
 * may hand it over re-quoted as a string of digits) or, since round 13, as a JSON string of decimal
 * digits only (no sign, no space, no fraction; a safe integer): Bybit V5 sends documented integers
 * such as the deposit record's `travelRuleStatus` as strings (live check, criterion 7). Read its
 * value with `integerOf`. `optional`: an absent field passes. The wire type decides, never the type
 * ccxt handed over: a JSON number 1 that ccxt re-quoted to "1" is not the documented string "1".
 */
export function typeProblem(row, key, documented, { tracked = false, optional = false } = {}) {
  const sent = sentType(row, key, tracked);
  if (sent === 'absent' && optional) return null;
  const value = row?.[key];
  if (documented === 'integer') {
    if (sent === 'string') {
      if (DIGITS.test(value) && Number.isSafeInteger(Number(value))) return null;
      return `the JSON string ${JSON.stringify(value)}, neither the documented JSON integer nor a string of decimal digits`;
    }
    const digits = typeof value === 'number' ? Number.isSafeInteger(value) : /^-?\d+$/.test(String(value));
    // For a tracked response the token as sent decides: `1.00000000000000001` or `1.0` parses to
    // the number 1, but it is not the documented integer (wire.mjs records the token's syntax).
    const syntax = wireIntegerSyntax(row, key);
    if (sent === 'number' && digits && syntax !== false) return null;
    if (sent === 'number' && syntax === false) {
      return `a JSON number written with a fraction or an exponent on the wire (${JSON.stringify(value)} after parsing), not the documented JSON integer`;
    }
    const what = sent === 'number' ? `the JSON number ${JSON.stringify(value)}` : IN_WORDS[sent];
    return `${what}, not the documented JSON integer`;
  }
  if (sent === documented) return null;
  const what =
    sent === 'number' ? `a JSON number (${JSON.stringify(value)} as ccxt handed it over)` : IN_WORDS[sent];
  return `${what}, not the documented JSON ${documented}`;
}

/**
 * The integer value of an integer-documented code that passed `typeProblem` (a JSON number, or a
 * string of digits as sent or as ccxt re-quoted a number), or undefined for anything else. Lookups
 * by code use this value, so the string "03" means 3.
 */
export function integerOf(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined;
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/** Whether `row[field]` is absent: not on the wire (when known), else undefined in the row. */
function absent(row, field) {
  const wire = wireType(row, field);
  if (wire !== undefined) return wire === 'absent';
  return !Object.hasOwn(row, field) || row[field] === undefined;
}

/**
 * The deposit minimum from one healthy network row (`key`, default `depositMin`): published (an
 * exact nonnegative decimal string, "0" included), unknown when the row has no such field, a hold
 * when the field is anything but a decimal string sent as a JSON string (a JSON number included).
 * `blankUnknown`: an empty string also means "not published" (an exchange that documents the
 * field as a string and sends "" when it has no value).
 */
export function minimumFrom(
  row,
  field,
  { venue, network, tracked = false, key = 'depositMin', blankUnknown = false },
) {
  if (absent(row, key) || (blankUnknown && row[key] === '')) return { known: false, value: null, field };
  const problem = amountProblem(row[key], wireType(row, key), tracked);
  if (problem) {
    throw hold(
      'DEPOSIT_MINIMUM_UNREADABLE',
      `${withVenue(venue, field)} for USDT on ${network.label} is ${problem}; fundkit does not guess a minimum, so it holds`,
    );
  }
  return { known: true, value: row[key], field };
}

/** The minimum of an exchange that publishes none for the network: shown as unknown. */
export function unknownMinimum(field) {
  return { known: false, value: null, field };
}

/**
 * An exact decimal field of undocumented meaning (Binance `depositDust`) of `row`: null when
 * absent (or null), {value, field} when it is an exact nonnegative decimal string, a hold otherwise
 * (a JSON number included).
 */
export function thresholdFrom(row, key, field, { venue, network, code, tracked = false }) {
  if (absent(row, key) || row[key] === null || row[key] === undefined) return null;
  const problem = amountProblem(row[key], wireType(row, key), tracked);
  if (problem) {
    throw hold(
      code,
      `${withVenue(venue, field)} for USDT on ${network.label} is ${problem}, so the network row is not healthy`,
    );
  }
  return { value: row[key], field };
}

/**
 * A deposit record's credited amount (`key`, default `amount`): {amount} (a decimal string as
 * sent), or {amount: null, amountUnavailable} with the reason when it is missing or not a decimal
 * string sent as a string.
 */
export function creditedAmount(row, field, { venue, tracked = false, key = 'amount' }) {
  if (absent(row, key)) {
    return {
      amount: null,
      amountUnavailable: `${withVenue(venue, field)} is missing from the deposit record`,
    };
  }
  const problem = amountProblem(row[key], wireType(row, key), tracked);
  if (problem) return { amount: null, amountUnavailable: `${withVenue(venue, field)} is ${problem}` };
  return { amount: row[key] };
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

/**
 * An exchange's transaction-hash text without a documented or observed suffix that names the
 * transfer's output (`suffix`, a RegExp anchored at the end: MEXC `:<digits>`, KuCoin `@<...>`);
 * any other text is returned unchanged.
 */
export function withoutSuffix(value, suffix) {
  return typeof value === 'string' && suffix ? value.replace(suffix, '') : value;
}

/** ccxt error classes that mean the API key may not make the call (ccxt base/errors.js names). */
const KEY_ERRORS = ['AuthenticationError', 'PermissionDenied', 'AccountNotEnabled', 'AccountSuspended'];

/**
 * keyCheck by one cheap read the top-up needs: an exchange answer that the key may not make it
 * (ccxt AuthenticationError and its subclasses) is KEY_CANNOT_READ. Such an answer can mean a wrong
 * API key, secret or passphrase (`passphrase`: the exchange has one), this server's IP missing from
 * the key's whitelist, or a missing permission, so the hold names all three, the permission in plain
 * words (`needs`) (repair round 1, item 7); any other failure is left to the caller
 * (EXCHANGE_ERROR). The exchange's own message is not repeated (it may quote the request).
 */
export async function probeKey(venue, needs, read, { passphrase = false } = {}) {
  try {
    await read();
  } catch (error) {
    if (KEY_ERRORS.includes(error?.name)) {
      const credentials = passphrase ? 'API key, secret or passphrase' : 'API key or secret';
      throw hold(
        'KEY_CANNOT_READ',
        `${venue} refused the API key for the deposit-side read (${error.name}). This can mean: the ${credentials} ` +
          `is wrong; this server's IP address is not on the key's IP whitelist; or the key lacks ${needs}. ` +
          `Check each of these on ${venue}`,
      );
    }
    throw error;
  }
}

/**
 * No deposit address exists yet for this network on the account: a hold with the owner's one-time
 * action. fundkit never creates one through an API create endpoint.
 */
export function addressMissing(venue, network, where = 'deposit page') {
  return hold(
    'DEPOSIT_ADDRESS_MISSING',
    `${venue} has no USDT deposit address on ${network.label} for this account yet. Open the ${venue} ${where} ` +
      `for USDT on ${network.label} once (that creates the address), then prepare the top-up again`,
  );
}

/** Marks a status-table entry as a provisional credit (statusFrom). */
export const PROVISIONAL = 'provisional';

/**
 * The deposit status `{status, text, raw, provisional?}` of a record by a documented table
 * (`table`: value -> [status, text, PROVISIONAL?]); an undocumented value is `pending` with its raw
 * value when `inProgress` says it is clearly in progress, otherwise `unknown` (slice 2, decision 7).
 * A status the exchange documents as credited ahead of its final confirmation is `pending` with
 * `provisional: true` (follow-ups, decision 1): `credited` only on the final success status.
 */
export function statusFrom(table, key, raw, venue, { inProgress = () => false } = {}) {
  const known = key !== undefined && Object.hasOwn(table, key) ? table[key] : null;
  if (known) {
    return {
      status: known[0],
      text: known[1],
      raw,
      ...(known[2] === PROVISIONAL ? { provisional: true } : {}),
    };
  }
  return {
    status: inProgress(raw) ? 'pending' : 'unknown',
    text: `undocumented ${venue} status ${JSON.stringify(raw ?? null)}`,
    raw,
  };
}

/**
 * A deposit-history search that did not complete (HISTORY_INCOMPLETE): it is neither a match nor
 * "no deposit", so topup_status treats the exchange as unread (never a valid negative).
 */
export function historyIncomplete(venue, why) {
  return hold(
    'HISTORY_INCOMPLETE',
    `the ${venue} deposit history search did not complete (${why}), so fundkit cannot tell whether ${venue} lists this transaction`,
  );
}

/**
 * Track one deposit-history search: `look(rows)` returns the row whose `key` (the transaction-hash
 * field) matches `txHash`, or undefined, and notes every row whose `key` is not a readable string
 * (its JSON type on the wire included). `unreadable()` names the first such row's problem, or null.
 * A row whose hash is an empty or blank string is skipped and counted (`withoutHash()`; follow-ups,
 * decision 7). `none()`: the answer of a completed search without a match: null, or
 * {notListed: true, withoutHash} when rows without a hash were seen.
 * `suffix`: a documented or observed suffix of the exchange's hash text, stripped before matching.
 */
export function historySearch(txHash, key, { tracked = false, suffix = null } = {}) {
  let unreadable = null;
  let withoutHash = 0;
  return {
    look(rows) {
      let found;
      for (const row of rows) {
        const problem = typeProblem(row, key, 'string', { tracked });
        if (problem) {
          unreadable ??= `a deposit record's ${key} is ${problem}`;
          continue;
        }
        if (row[key].trim() === '') {
          withoutHash += 1;
          continue;
        }
        if (found === undefined && sameHash(withoutSuffix(row[key], suffix), txHash)) found = row;
      }
      return found;
    },
    unreadable: () => unreadable,
    withoutHash: () => withoutHash,
    none: () => (withoutHash > 0 ? { notListed: true, withoutHash } : null),
  };
}

const DAY_MS = 24 * 60 * 60_000;
/** How far before the plan's creation a deposit lookup starts (clock skew between us and the exchange). */
export const LOOKUP_MARGIN_MS = 10 * 60_000;

/**
 * The time windows of a deposit-history search (G4, repair round 8): successive intervals of just
 * under the API's maximum (`maxDays`) from `since` (ms) through `until` (ms, the time of the
 * lookup), each starting where the previous one ended, so together they cover [since, until].
 * Without `since`, one window without times (the API default applies).
 */
export function lookupWindows(since, maxDays, until = Date.now()) {
  if (!Number.isFinite(since)) return [{}];
  const span = maxDays * DAY_MS - 60_000;
  let startTime = Math.max(0, Math.floor(since));
  const last = Math.max(startTime, Math.floor(Number.isFinite(until) ? until : Date.now()));
  const windows = [];
  for (;;) {
    const endTime = Math.min(startTime + span, last);
    windows.push({ startTime, endTime });
    if (endTime >= last) return windows;
    startTime = endTime;
  }
}

/**
 * The request budget of one deposit-history search: `take(next)` counts one request, and throws
 * HISTORY_INCOMPLETE (naming `next`, the request that was not made) once `limit` requests were
 * made: an interval or page is left unsearched, so the search is never a completed negative.
 */
export function requestBudget(venue, limit) {
  let used = 0;
  return {
    take(next) {
      if (used >= limit) {
        throw historyIncomplete(venue, `its request budget of ${limit} requests ran out before ${next}`);
      }
      used += 1;
    },
  };
}

export function nowIso() {
  return new Date().toISOString();
}
