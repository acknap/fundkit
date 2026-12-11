// One transfer between an exchange's deposit and trading accounts (Phase B, decisions 3, 5 and 6), and
// the status of a journaled one. Shared by exchange_transfer, exchange_transfer_status and the automatic
// transfer after a credited top-up.
//
// Order of a transfer: the exchange's transfer lock; the account mode (fail closed); the figure the
// amount may not exceed, read just before the call; the amount (at most that figure, at most the
// exchange's precision); the record journaled (atomic, fsynced); then exactly one transfer call. A
// journaled transfer is never sent again: its status only reads the exchange.

import { compareDecimal } from '../amount.mjs';
import { exchangeLabel } from '../credentials/exchanges.mjs';
import { hold, isHold } from '../errors.mjs';
import { DECIMAL } from '../venues/common.mjs';
import { canonicalDecimal, decimalPlaces, DIRECTIONS, isZero, truncateDecimal } from './common.mjs';
import { inspectTransfer, newTransferId } from './record.mjs';

const NOTHING_MOVED = 'Nothing was moved.';
const NEVER_AGAIN = 'fundkit never sends this transfer again';

/** A hold answer: nothing was journaled or sent. */
export function holdAnswer(error, scrub = String) {
  // `scrub` redacts the session's secret values: a hold may quote an exchange's answer.
  return { error: error.code, hold: true, message: scrub(error.message), nothingMoved: true };
}

/**
 * The amount to send: "max" is the figure cut to the exchange's precision; a decimal string must have at
 * most that precision and must not exceed the figure. Holds otherwise (nothing is moved).
 */
export function chooseAmount(requested, figure, { precision, label, direction }) {
  const what =
    direction === 'to_trading'
      ? `the available USDT in the ${label} deposit account (${figure.field}: ${figure.amount})`
      : `the USDT ${label} reports as transferable out of the trading account (${figure.field}: ${figure.amount})`;
  if (requested === 'max') {
    const amount = truncateDecimal(figure.amount, precision);
    if (isZero(amount)) {
      throw hold('TRANSFER_NOTHING_AVAILABLE', `"max" is zero: ${what}. ${NOTHING_MOVED}`);
    }
    return amount;
  }
  const amount = canonicalDecimal(requested);
  if (decimalPlaces(amount) > precision) {
    throw hold(
      'AMOUNT_TOO_PRECISE',
      `the amount ${requested} has more than the ${precision} decimals ${label} accepts for a transfer. ${NOTHING_MOVED}`,
    );
  }
  if (compareDecimal(amount, figure.amount) > 0) {
    throw hold('TRANSFER_EXCEEDS_AVAILABLE', `${requested} USDT is more than ${what}. ${NOTHING_MOVED}`);
  }
  return amount;
}

function checkRequest(direction, amount) {
  if (!DIRECTIONS.includes(direction)) {
    throw hold(
      'TRANSFER_DIRECTION_INVALID',
      `direction must be "to_trading" or "to_deposit". ${NOTHING_MOVED}`,
    );
  }
  if (amount === 'max') return;
  if (typeof amount !== 'string' || !DECIMAL.test(amount)) {
    throw hold(
      'AMOUNT_INVALID',
      `the amount ${JSON.stringify(amount ?? null)} is not "max" or a plain decimal number such as "2" or "10.5". ${NOTHING_MOVED}`,
    );
  }
  if (isZero(amount)) {
    throw hold('AMOUNT_NOT_POSITIVE', `the amount must be greater than zero. ${NOTHING_MOVED}`);
  }
}

/** The answer for a journaled transfer record and its outcome (decision 6). */
export function transferAnswer(record, adapter) {
  const label = adapter?.label ?? exchangeLabel(record.exchange);
  const outcome = record.outcome ?? null;
  const base = {
    transferId: record.transferId,
    exchange: record.exchange,
    mode: record.mode,
    direction: record.direction,
    from: record.from,
    to: record.to,
    amount: record.amount,
    journaledAt: record.createdAt,
    ...(record.origin?.planId ? { planId: record.origin.planId } : {}),
    ...(outcome?.exchangeId ? { exchangeId: outcome.exchangeId } : {}),
    ...(outcome?.exchangeCode ? { exchangeCode: outcome.exchangeCode } : {}),
    ...(outcome?.exchangeText ? { exchangeText: outcome.exchangeText } : {}),
  };
  const where = adapter?.whereToCheck ?? `the ${label} transfer history`;
  const state = record.state === 'journaled' ? 'unknown' : record.state;
  if (state === 'done') {
    return {
      status: 'done',
      ...base,
      message: `${label} moved ${record.amount} USDT from ${record.from} to ${record.to}.`,
    };
  }
  if (state === 'pending') {
    return {
      status: 'pending',
      ...base,
      message:
        `${label} reports the transfer of ${record.amount} USDT from ${record.from} to ${record.to} as pending. ` +
        `Call exchange_transfer_status with this transferId later; ${NEVER_AGAIN}.`,
    };
  }
  if (state === 'refused' && outcome?.held) {
    return {
      status: 'refused',
      error: outcome.error ?? 'TRANSFER_REFUSED',
      ...base,
      nothingMoved: true,
      message:
        `fundkit did not send the automatic transfer: ${outcome.exchangeText} It is not attempted again; move ` +
        'the USDT with exchange_transfer if it is still wanted.',
    };
  }
  if (state === 'refused') {
    const permission = outcome?.permission
      ? ` The API key needs the ${label} permission "${outcome.permission}" (docs/secrets.md, section "Transfer permissions").`
      : '';
    return {
      status: 'refused',
      error: outcome?.error ?? 'TRANSFER_REFUSED',
      ...(outcome?.permission ? { permission: outcome.permission } : {}),
      ...base,
      nothingMoved: true,
      message: `${label} refused the transfer (${outcome?.exchangeCode ?? 'refused'}: ${outcome?.exchangeText ?? 'refused'}).${permission} ${NOTHING_MOVED}`,
    };
  }
  const why =
    record.state === 'journaled'
      ? 'the answer to the transfer call was never recorded'
      : (outcome?.exchangeText ?? 'no documented answer');
  return {
    status: 'unknown',
    ...base,
    message:
      `fundkit cannot tell whether ${label} moved ${record.amount} USDT from ${record.from} to ${record.to} (${why}). ` +
      `Check ${where}, and call exchange_transfer_status with this transferId; ${NEVER_AGAIN}.`,
  };
}

/**
 * What the other intact transfer records of this exchange hold: their exchange ids and the ids of the
 * history rows their outcome rests on (`claimed`: never a candidate twice); those that are done (`done`:
 * an adapter whose done may rest on no stored row id keeps that transfer's row from other transfers); and
 * those not resolved yet (`open`: journaled, unknown or pending, so possibly moved: they may own a history row
 * that carries no transfer's id).
 */
function otherTransfers(journal, record) {
  const claimed = new Set();
  const done = [];
  const open = [];
  for (const entry of journal.listTransfers()) {
    if (entry.id === record.transferId) continue;
    const info = inspectTransfer(entry);
    if (!info.trusted || info.record.exchange !== record.exchange) continue;
    for (const id of [info.record.outcome?.exchangeId, info.record.outcome?.historyId]) {
      if (typeof id === 'string' && id !== '') claimed.add(id);
    }
    if (info.record.state === 'done') done.push(info.record);
    if (['journaled', 'unknown', 'pending'].includes(info.record.state)) open.push(info.record);
  }
  return { claimed, done, open };
}

/**
 * The adapter's answer for a sent (or possibly sent) transfer; never throws: a failure is unknown. Its text
 * and its code may quote the exchange's error reply (Gate's label and message of a failed lookup, the label
 * of a failed send): redacted like the text of a thrown error before they reach a result or a record.
 */
async function safely(label, fn, scrub) {
  let outcome;
  try {
    outcome = await fn();
  } catch (error) {
    return {
      state: 'unknown',
      exchangeText: `the ${label} call failed (${scrub(error?.message ?? String(error))})`,
    };
  }
  if (outcome === null || typeof outcome !== 'object') return outcome;
  const masked = { ...outcome };
  for (const key of ['exchangeCode', 'exchangeText']) {
    if (typeof outcome[key] === 'string') masked[key] = scrub(outcome[key]);
  }
  return masked;
}

/**
 * The status of journaled transfer `transferId` (exchange_transfer_status): a final state (done, refused)
 * as journaled; otherwise the adapter resolves it (by client id, or by a history match) and the record
 * is updated. Never sends.
 */
export async function transferStatus({ journal, transferId, adapterFor, scrub = String, now = Date.now }) {
  const entry = journal.readTransfer(transferId);
  if (!entry) {
    return { error: 'TRANSFER_UNKNOWN', message: `no transfer ${transferId} in ${journal.transfersDir}` };
  }
  const info = inspectTransfer(entry);
  if (!info.trusted) {
    return {
      status: 'unknown',
      error: 'TRANSFER_CORRUPT',
      transferId,
      damage: info.damage,
      unverified: info.unverified,
      message:
        `the journal record of transfer ${transferId} fails its checks, so fundkit does not use it; it may have moved ` +
        `funds. Check the exchange's transfer history (docs/troubleshooting.md, section "A damaged transfer record"); ` +
        `${NEVER_AGAIN}.`,
    };
  }
  const { record } = info;
  if (record.state === 'done' || record.state === 'refused') return transferAnswer(record, null);
  const resolved = await adapterFor(record.exchange);
  if (resolved.needed) {
    return {
      ...resolved.needed,
      transferId,
      journaledState: record.state,
      message: `${resolved.needed.message}. The transfer is journaled; its state is read once the ${exchangeLabel(record.exchange)} keys are connected. ${NEVER_AGAIN}.`,
      next:
        'Show choiceStep now (one question, two options, Doppler Service Token first); once connected, call ' +
        'resume.tool with resume.arguments. This status call sends nothing.',
    };
  }
  const { adapter } = resolved;
  const outcome = await safely(
    adapter.label,
    () => adapter.resolve(record, otherTransfers(journal, record)),
    scrub,
  );
  const updated = {
    ...record,
    state: outcome.state === 'unknown' && record.state === 'pending' ? 'pending' : outcome.state,
    outcome: { ...record.outcome, ...outcome, checkedAt: new Date(now()).toISOString() },
  };
  if (outcome.state === 'unknown' && record.state === 'pending') {
    // A documented pending state stays pending until the exchange says more.
    updated.outcome = {
      ...record.outcome,
      checkedAt: updated.outcome.checkedAt,
      lastCheck: outcome.exchangeText,
    };
  }
  journal.saveTransfer(updated);
  return transferAnswer(updated, adapter);
}

/**
 * Send one transfer. Options: adapter, journal, exchange, direction, amount ("max" or a decimal string),
 * transferId (default new), origin ({planId} for an automatic transfer), depositAccount (the account a
 * deposit was credited to, where an exchange has two), scrub (redacts secrets from texts). Returns the
 * answer body.
 */
export async function executeTransfer({
  adapter,
  journal,
  exchange,
  direction,
  amount,
  transferId = newTransferId(),
  origin = null,
  depositAccount = undefined,
  scrub = String,
  now = Date.now,
}) {
  let release = null;
  let journaled = null;
  try {
    checkRequest(direction, amount);
    release = journal.transferLock(exchange);
    if (!release) {
      throw hold(
        'TRANSFER_BUSY',
        `another ${adapter.label} transfer is in progress in fundkit; call again when it has finished. ${NOTHING_MOVED}`,
      );
    }
    if (journal.readTransfer(transferId)) {
      throw hold('TRANSFER_EXISTS', `transfer ${transferId} is already journaled; ${NEVER_AGAIN}.`);
    }
    const context = await adapter.detect();
    if (!context.needed) {
      return {
        status: 'notNeeded',
        exchange,
        mode: context.mode,
        deposit: context.deposit,
        trading: context.trading,
        nothingMoved: true,
        message: `${adapter.label} in ${context.modeText} mode keeps deposits and trading in one account; no transfer is needed. ${NOTHING_MOVED}`,
      };
    }
    const route = adapter.route(context, direction, depositAccount);
    let figure;
    if (direction === 'to_trading') {
      figure = await adapter.depositAvailable(context, route.from);
    } else {
      await adapter.beforeToDeposit?.(context);
      figure = await adapter.tradingTransferable(context);
    }
    const chosen = chooseAmount(amount, figure, {
      precision: adapter.precision,
      label: adapter.label,
      direction,
    });
    const record = {
      version: 1,
      kind: 'transfer',
      transferId,
      exchange,
      mode: context.mode,
      direction,
      from: route.from,
      to: route.to,
      amount: chosen,
      requested: amount,
      limit: figure,
      clientId: adapter.clientIdFor(transferId),
      createdAt: new Date(now()).toISOString(),
      origin,
      state: 'journaled',
    };
    // The other transfers, read before this one is journaled (a failed read: nothing is sent).
    const others = otherTransfers(journal, record);
    journal.saveTransfer(record);
    journaled = record;
    const outcome = await safely(adapter.label, () => adapter.send(record, context, others), scrub);
    const sent = {
      ...record,
      state: outcome.state,
      outcome: { ...outcome, checkedAt: new Date(now()).toISOString() },
    };
    journal.saveTransfer(sent);
    return transferAnswer(sent, adapter);
  } catch (error) {
    if (journaled) {
      // The transfer may have been sent: never "nothing moved".
      const why = `fundkit could not record the answer: ${scrub(error?.message ?? String(error))}`;
      return transferAnswer(
        { ...journaled, state: 'unknown', outcome: { state: 'unknown', exchangeText: why } },
        adapter,
      );
    }
    if (isHold(error)) return holdAnswer(error, scrub);
    return holdAnswer(
      hold(
        'EXCHANGE_ERROR',
        `${adapter.label} could not be read: ${scrub(error?.message ?? String(error))}. ${NOTHING_MOVED}`,
      ),
    );
  } finally {
    release?.();
  }
}
