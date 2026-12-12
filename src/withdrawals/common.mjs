// Rules shared by the withdrawal adapters (Phase C): how a network configuration is read (decisions 3, 4 and 5),
// how an exchange answer becomes an outcome (decision 8), and how a history row without the withdrawal's own id
// is matched (decision 8, Phase B's rule).

import { compareDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import { DECIMAL, typeProblem } from '../venues/common.mjs';
import { CLOCK_SLACK_MS, codeOf, errorBody, isZero } from '../transfers/common.mjs';

export const NOTHING_WITHDRAWN = 'Nothing was withdrawn.';

/** The codes of decision 8 a documented refusal maps to (and AMOUNT_TOO_PRECISE, WITHDRAW_REFUSED). */
export const REFUSALS = Object.freeze({
  permission: 'WITHDRAW_PERMISSION_MISSING',
  address: 'WITHDRAW_ADDRESS_NOT_ALLOWED',
  disabled: 'WITHDRAW_DISABLED',
  minimum: 'WITHDRAW_BELOW_MINIMUM',
  balance: 'WITHDRAW_EXCEEDS_AVAILABLE',
  limit: 'WITHDRAW_LIMIT_EXCEEDED',
  locked: 'WITHDRAW_LOCKED',
  precision: 'AMOUNT_TOO_PRECISE',
  other: 'WITHDRAW_REFUSED',
});

/** A hold for a configuration field fundkit cannot read: nothing is planned or sent. */
export function configUnreadable(label, network, field, why) {
  return hold(
    'WITHDRAW_CONFIG_UNREADABLE',
    `${label} ${field} for USDT withdrawals on ${network.label} is ${why}, so fundkit does not plan the withdrawal. ${NOTHING_WITHDRAWN}`,
  );
}

/** A decimal amount of a configuration row that must be a decimal string on the wire; a hold otherwise. */
export function configDecimal(label, network, row, key, field, { tracked = false } = {}) {
  const problem = typeProblem(row, key, 'string', { tracked });
  if (problem) throw configUnreadable(label, network, field, problem);
  if (!DECIMAL.test(row[key])) {
    throw configUnreadable(label, network, field, `${JSON.stringify(row[key])}, not a plain decimal string`);
  }
  return row[key];
}

/**
 * The fee as one fixed readable figure (decision 5, the lead's reading): the fixed fee `key` of `row`, a decimal
 * string on the wire, with every percentage or extra part (`extras`: [{row, key, field}]) absent, null, an empty
 * string or zero (a JSON string; a trailing % sign is allowed). Anything else is WITHDRAW_FEE_UNREADABLE: nothing is planned or sent.
 */
export function fixedFee(label, network, row, key, field, extras = [], { tracked = false } = {}) {
  const unreadable = (why) =>
    hold(
      'WITHDRAW_FEE_UNREADABLE',
      `${label}'s withdrawal fee for USDT on ${network.label} is not one fixed readable figure (${why}), so fundkit ` +
        `cannot tell what the withdrawal costs. ${NOTHING_WITHDRAWN}`,
    );
  const problem = typeProblem(row, key, 'string', { tracked });
  if (problem) throw unreadable(`${field} is ${problem}`);
  if (!DECIMAL.test(row[key])) throw unreadable(`${field} is ${JSON.stringify(row[key])}`);
  for (const extra of extras) {
    const value = extra.row?.[extra.key];
    if (value === undefined || value === null || value === '') continue;
    const sent = typeProblem(extra.row, extra.key, 'string', { tracked });
    // A percentage may be written with its sign ("0%", Gate's withdraw_percent_on_chains); only zero passes.
    const figure = typeof value === 'string' ? value.replace(/%$/, '') : value;
    if (sent || typeof figure !== 'string' || !DECIMAL.test(figure) || !isZero(figure)) {
      throw unreadable(`${extra.field} is ${JSON.stringify(value)}, not absent, empty or zero`);
    }
  }
  return row[key];
}

/** A precision given as a count of decimals (an integer, or a string of digits); a hold otherwise. */
export function precisionDigits(
  label,
  network,
  row,
  key,
  field,
  { documented = 'string', tracked = false } = {},
) {
  const value = row?.[key];
  const problem = typeProblem(row, key, documented, { tracked });
  const digits = typeof value === 'number' ? value : Number(value);
  if (problem || !Number.isSafeInteger(digits) || digits < 0 || !/^\d+$/.test(String(value))) {
    throw configUnreadable(label, network, field, problem ?? JSON.stringify(value ?? null));
  }
  return digits;
}

/** The number of decimals of a step such as "0.01" (2) or "1" (0); null for a step that is no power of ten. */
export function stepDecimals(step) {
  if (/^1(?:\.0*)?$/.test(step)) return 0;
  const match = /^0\.(0*)1$/.exec(step);
  return match ? match[1].length + 1 : null;
}

/** Whether decimal `amount` is a whole multiple of decimal `step` (a step of zero: any amount). */
export function multipleOf(amount, step) {
  if (isZero(step)) return true;
  const [aWhole, aFraction = ''] = amount.split('.');
  const [sWhole, sFraction = ''] = step.split('.');
  const scale = Math.max(aFraction.length, sFraction.length);
  const a = BigInt(aWhole + aFraction.padEnd(scale, '0'));
  const s = BigInt(sWhole + sFraction.padEnd(scale, '0'));
  return a % s === 0n;
}

/** The hash of an exchange's transaction id: a 32-byte hex hash (with or without 0x) as 0x-lowercase, else null. */
export function txHashOf(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const bare = text.startsWith('0x') || text.startsWith('0X') ? text.slice(2) : text;
  return /^[0-9a-fA-F]{64}$/.test(bare) ? `0x${bare.toLowerCase()}` : null;
}

/**
 * The outcome of a failed withdraw call by the exchange's documented codes (decision 8): `codes` maps a code
 * to {cause (a REFUSALS key), text, permission?, action?}. A documented code is `refused`; anything else (a
 * lost response, an HTTP 5XX, an undocumented code, no body) is `unknown`.
 */
export function failedSend(label, code, codes, error) {
  const known = code !== null && Object.hasOwn(codes, code) ? codes[code] : null;
  const status = Number.isInteger(error?.httpStatus) ? error.httpStatus : null;
  if (known && !(status !== null && status >= 500)) {
    return {
      state: 'refused',
      error: REFUSALS[known.cause],
      exchangeCode: code,
      exchangeText: known.text,
      ...(known.permission ? { permission: known.permission } : {}),
      ...(known.action ? { action: known.action } : {}),
    };
  }
  let text;
  if (status !== null && status >= 500) text = `${label} answered HTTP ${status}`;
  else if (code === null) text = `no documented answer from ${label} (${error?.name ?? 'error'})`;
  else text = `${label} answered the undocumented code ${code}`;
  return { state: 'unknown', ...(code === null ? {} : { exchangeCode: code }), exchangeText: text };
}

/** The code `key` of a failed call's error body (codeOf over errorBody), or null. */
export function errorCode(error, key = 'code') {
  return codeOf(errorBody(error), key);
}

/** Whether two EVM addresses are equal (letter case ignored). */
export function sameAddress(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

/**
 * The one history row of `record` among `rows` that carry no withdrawal id of fundkit's (decision 8, Phase B's
 * rule): `rows` are already the rows to the hot wallet on the plan's chain with the plan's amount; a row another
 * withdrawal holds (`claimed`) is no candidate, and an open withdrawal of the same exchange, network and amount
 * whose own row cannot be told (`open`) may own any candidate from its journaled time on. Evidence only when one
 * candidate is left and no other open withdrawal may own it; otherwise null with `reason`.
 */
export function soleRow(rows, { idOf, timeOf, record, claimed = new Set(), open = [] }) {
  const since = Date.parse(record.journaledAt) - CLOCK_SLACK_MS;
  const candidates = rows.filter((row) => timeOf(row) >= since && !claimed.has(String(idOf(row))));
  if (candidates.length === 0) return { row: null, reason: 'no matching record yet' };
  if (candidates.length > 1) {
    return {
      row: null,
      reason: `${candidates.length} matching records, so fundkit cannot tell which one it is`,
    };
  }
  const latest = timeOf(candidates[0]);
  const rivals = open.filter(
    (other) =>
      other.withdrawalId !== record.withdrawalId &&
      other.plan.network.key === record.plan.network.key &&
      compareDecimal(other.plan.amount, record.plan.amount) === 0 &&
      !other.outcome?.exchangeId &&
      Date.parse(other.journaledAt) - CLOCK_SLACK_MS <= latest,
  );
  if (rivals.length > 0) {
    return {
      row: null,
      reason:
        `1 matching record that another open withdrawal of this amount may own (${rivals.map((other) => other.withdrawalId).join(', ')}), ` +
        'so fundkit cannot tell whether it is this one',
    };
  }
  return { row: candidates[0] };
}

/** The outcome of a history row's documented status (`table`: status -> [state, text, returned?]). */
export function statusOutcome(label, table, status, extra = {}) {
  const key = String(status);
  const known = Object.hasOwn(table, key) ? table[key] : null;
  if (!known) {
    return {
      state: 'unknown',
      exchangeStatus: key,
      exchangeText: `${label} reports the undocumented withdrawal status ${JSON.stringify(status)}`,
      ...extra,
    };
  }
  const [state, text, returned] = known;
  return {
    state,
    exchangeStatus: key,
    exchangeText: text,
    ...(returned ? { returned: true } : {}),
    ...extra,
  };
}
