// Transfer records (Phase B, decision 5): their ids and what a journaled transfer record can be trusted for.
//
// A transfer record is journaled before the exchange call and never sent again: whatever state it holds,
// `exchange_transfer_status` only reads the exchange. A record that fails a check (unreadable, a field
// of the wrong form, another id than its file name) is damaged: it is never sent, reported in the
// transfer results' `journalWarning` only, and its fields are shown as unverified.

import crypto from 'node:crypto';
import { EXCHANGES } from '../credentials/exchanges.mjs';
import { DECIMAL } from '../venues/common.mjs';

const TRANSFER_ID = /^tr-[0-9a-f]{32}$/;
/** The states of a journaled transfer: before the answer, then the outcome of decision 6. */
export const TRANSFER_STATES = Object.freeze(['journaled', 'done', 'pending', 'refused', 'unknown']);
const DIRECTIONS = ['to_trading', 'to_deposit'];

export const isTransferId = (id) => typeof id === 'string' && TRANSFER_ID.test(id);

export function newTransferId() {
  return `tr-${crypto.randomBytes(16).toString('hex')}`;
}

/** The one transfer id of a plan's automatic transfer (decision 7): `tr-` and the plan id's 32 hex digits. */
export function planTransferId(planId) {
  return `tr-${planId.slice(3)}`;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * What a transfer journal entry (Journal#readTransfer / #listTransfers) can be trusted for:
 * {trusted: true, record} for an intact record, else {trusted: false, file, damage: [...], unverified}.
 */
export function inspectTransfer(entry) {
  const damage = [];
  const fail = (field, why) => damage.push(`${field} ${why}`);
  const record = entry.record;
  if (entry.problem) {
    fail('the file', entry.problem);
  } else if (!isObject(record)) {
    fail('the record', 'is not a JSON object');
  } else {
    if (entry.misnamed) fail('the file name', entry.misnamed);
    if (record.version !== 1) fail('version', `is ${JSON.stringify(record.version ?? null)}, not 1`);
    if (record.kind !== 'transfer') fail('kind', 'is not "transfer"');
    if (!entry.misnamed && record.transferId !== entry.id) {
      fail('transferId', `is ${JSON.stringify(record.transferId ?? null)}, not ${entry.id}`);
    }
    if (typeof record.exchange !== 'string' || !Object.hasOwn(EXCHANGES, record.exchange)) {
      fail('exchange', 'names no supported exchange');
    }
    if (!DIRECTIONS.includes(record.direction)) fail('direction', 'is not to_trading or to_deposit');
    if (typeof record.amount !== 'string' || !DECIMAL.test(record.amount)) fail('amount', 'is not a decimal');
    if (typeof record.createdAt !== 'string' || Number.isNaN(Date.parse(record.createdAt))) {
      fail('createdAt', 'is not a readable time');
    }
    if (!TRANSFER_STATES.includes(record.state)) fail('state', `is ${JSON.stringify(record.state ?? null)}`);
    if (typeof record.from !== 'string' || typeof record.to !== 'string') {
      fail('from/to', 'are not account names');
    }
  }
  if (damage.length === 0) return { trusted: true, record, file: entry.file };
  const unverified = {};
  if (isObject(record)) {
    for (const key of ['transferId', 'exchange', 'direction', 'amount', 'from', 'to', 'createdAt', 'state']) {
      if (typeof record[key] === 'string') unverified[key] = record[key];
    }
  }
  return { trusted: false, file: entry.file, id: entry.id, damage, unverified };
}
