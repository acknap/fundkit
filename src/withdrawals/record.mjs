// Withdrawal records (Phase C, decision 7): their ids and what a journaled withdrawal record can be trusted for.
//
// withdraw_prepare journals the plan as a `prepared` record; withdraw_confirm turns it `declined` (the owner
// declined the card), `held` (a check after the approval stopped it: nothing sent), or `journaled` just before
// the one exchange call, and then records the answer (pending, refused, failed, arrived, unknown). A record in
// `journaled` or any later state is never sent again: withdraw_status only reads. A record that fails a check
// (unreadable, a plan that no longer matches its hash, another id than its file name) is damaged: it is never
// sent, it may have been sent, and it is reported in the withdrawal results' `journalWarning` only.

import crypto from 'node:crypto';
import { EXCHANGES } from '../credentials/exchanges.mjs';
import { coinOf, isNetworkToken, NETWORKS } from '../networks.mjs';
import { planHash } from '../plan.mjs';
import { DECIMAL } from '../venues/common.mjs';

const WITHDRAWAL_ID = /^wd-[0-9a-f]{32}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The states of a withdrawal record. */
export const WITHDRAWAL_STATES = Object.freeze([
  'prepared',
  'declined',
  'held',
  'journaled',
  'pending',
  'refused',
  'failed',
  'arrived',
  'unknown',
]);
/** States in which nothing was ever sent: the plan before or without the one exchange call. */
export const UNSENT_STATES = Object.freeze(['prepared', 'declined', 'held']);

export const isWithdrawalId = (id) => typeof id === 'string' && WITHDRAWAL_ID.test(id);

export function newWithdrawalId() {
  return `wd-${crypto.randomBytes(16).toString('hex')}`;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const readableTime = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value));

/** Every failed check of `plan` (the plan inside a record named `id`), as texts. */
function planDamage(plan, id, exchange) {
  if (!isObject(plan)) return ['the plan is not a JSON object'];
  const damage = [];
  const fail = (field, why) => damage.push(`plan.${field} ${why}`);
  if (plan.withdrawalId !== id) {
    fail('withdrawalId', `is ${JSON.stringify(plan.withdrawalId ?? null)}, not ${id}`);
  }
  if (typeof plan.hash !== 'string' || plan.hash !== planHash(plan)) {
    fail('hash', 'does not match the plan fields (the plan was changed after it was prepared)');
  }
  if (plan.exchange !== exchange) fail('exchange', 'is not the record exchange');
  for (const key of ['amount', 'fee', 'debit']) {
    if (typeof plan[key] !== 'string' || !DECIMAL.test(plan[key])) fail(key, 'is not a decimal');
  }
  if (typeof plan.hotWallet !== 'string' || !ADDRESS.test(plan.hotWallet)) {
    fail('hotWallet', 'is not an address');
  }
  const network =
    isObject(plan.network) && Object.hasOwn(NETWORKS, plan.network.key) ? NETWORKS[plan.network.key] : null;
  if (!network) {
    fail('network', 'names no supported network');
  } else {
    if (plan.network.chainId !== network.chainId) fail('network.chainId', `is not ${network.chainId}`);
    // Spec "Hyperliquid and Aster in fundkit" v2, decision 8: the exchange's coin on the network (USDT for every
    // record written before).
    if (!isNetworkToken(network, plan.token) || plan.token.symbol !== coinOf(exchange)) {
      fail('token', `is not the ${coinOf(exchange)} contract of ${network.label} with its decimals`);
    }
  }
  if (!['on_top', 'deducted', 'unverified'].includes(plan.feeMode)) {
    fail('feeMode', 'is not on_top, deducted or unverified');
  }
  if (!readableTime(plan.expiresAt)) fail('expiresAt', 'is not a readable time');
  return damage;
}

/**
 * What a withdrawal journal entry (Journal#readWithdrawal / #listWithdrawals) can be trusted for:
 * {trusted: true, record} for an intact record, else {trusted: false, file, id, damage: [...], unverified}.
 */
export function inspectWithdrawal(entry) {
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
    if (record.kind !== 'withdrawal') fail('kind', 'is not "withdrawal"');
    if (!entry.misnamed && record.withdrawalId !== entry.id) {
      fail('withdrawalId', `is ${JSON.stringify(record.withdrawalId ?? null)}, not ${entry.id}`);
    }
    if (typeof record.exchange !== 'string' || !Object.hasOwn(EXCHANGES, record.exchange)) {
      fail('exchange', 'names no supported exchange');
    }
    if (!WITHDRAWAL_STATES.includes(record.state)) {
      fail('state', `is ${JSON.stringify(record.state ?? null)}`);
    }
    if (!readableTime(record.createdAt)) fail('createdAt', 'is not a readable time');
    if (WITHDRAWAL_STATES.includes(record.state) && !UNSENT_STATES.includes(record.state)) {
      if (!readableTime(record.journaledAt)) fail('journaledAt', 'is not a readable time');
    }
    damage.push(...planDamage(record.plan, entry.misnamed ? record.withdrawalId : entry.id, record.exchange));
  }
  if (damage.length === 0) return { trusted: true, record, file: entry.file };
  const unverified = {};
  if (isObject(record)) {
    for (const key of ['withdrawalId', 'exchange', 'state', 'createdAt', 'journaledAt']) {
      if (typeof record[key] === 'string') unverified[key] = record[key];
    }
    if (isObject(record.plan)) {
      for (const key of ['amount', 'fee', 'hotWallet']) {
        if (typeof record.plan[key] === 'string') unverified[key] = record.plan[key];
      }
      if (isObject(record.plan.network) && typeof record.plan.network.key === 'string') {
        unverified.network = record.plan.network.key;
      }
    }
  }
  return { trusted: false, file: entry.file, id: entry.id, damage, unverified };
}
