// One withdrawal to the hot wallet (Phase C, decisions 3 to 8): the plan, the send after the owner's approval,
// and the status of a journaled one. Shared by withdraw_prepare, withdraw_confirm and withdraw_status.
//
// Order after the approval (decision 7): the expiry check; a fresh read of the enabled flag, the fee and the
// available USDT; the hot-wallet address check; the journal write (atomic, fsynced); then exactly one call to
// the exchange. A journaled withdrawal is never sent again: its status only reads the exchange and the chain.

import { compareDecimal, formatUnits } from '../amount.mjs';
import { errorText, tokenTransfers } from '../chain.mjs';
import { sendWalletStep } from '../wallet-transfer.mjs';
import { exchangeLabel } from '../credentials/exchanges.mjs';
import { hold, isHold } from '../errors.mjs';
import { coinOf, explorerLink, NETWORKS, NETWORK_ORDER, normalizeNetwork, tokenOf } from '../networks.mjs';
import { isExpired } from '../plan.mjs';
import { decimalPlaces, isZero } from '../transfers/common.mjs';
import { DECIMAL } from '../venues/common.mjs';
import { multipleOf, NOTHING_WITHDRAWN, REFUSALS } from './common.mjs';
import { addDecimal, buildWithdrawalPlan } from './plan.mjs';
import { inspectWithdrawal, UNSENT_STATES } from './record.mjs';

const NEVER_AGAIN = 'fundkit never sends this withdrawal again';
const PERMISSIONS_DOC = 'docs/secrets.md, section "Withdrawal permissions and the hot-wallet address"';
const UNKNOWN_DOC = 'docs/troubleshooting.md, section "A withdrawal that is unknown or pending"';
const DAMAGED_DOC = 'docs/troubleshooting.md, section "A damaged withdrawal record"';

/** A hold answer: nothing was journaled or sent. */
export function holdAnswer(error, scrub = String) {
  return { error: error.code, hold: true, message: scrub(error.message), nothingWithdrawn: true };
}

/** An exchange read or another call before the journal write that failed: a hold, nothing sent. */
function asHold(label, error, scrub) {
  if (isHold(error)) return hold(error.code, scrub(error.message));
  return hold(
    'EXCHANGE_ERROR',
    `${label} could not be read: ${scrub(error?.message ?? String(error))}. ${NOTHING_WITHDRAWN}`,
  );
}

function checkAmount(amount) {
  if (typeof amount !== 'string' || !DECIMAL.test(amount)) {
    throw hold(
      'AMOUNT_INVALID',
      `the amount ${JSON.stringify(amount ?? null)} is not a plain decimal number such as "2" or "10.5" ("max" is not ` +
        `supported for withdrawals). ${NOTHING_WITHDRAWN}`,
    );
  }
  if (isZero(amount)) {
    throw hold('AMOUNT_NOT_POSITIVE', `the amount must be greater than zero. ${NOTHING_WITHDRAWN}`);
  }
}

/**
 * Decision 4: the named network, used or refused; without a name, the first of NETWORK_ORDER whose USDT
 * withdrawal the exchange reports as enabled (a live read). A network the exchange does not list is skipped;
 * any other read failure stops the choice.
 */
async function chooseNetwork(adapter, context, exchange, requested) {
  const label = adapter.label;
  const coin = coinOf(exchange);
  const read = async (network) => {
    if (network.ids[exchange] === null) {
      throw hold('NETWORK_NOT_LISTED', `${label} lists no ${coin} on ${network.label}`);
    }
    return adapter.config(network, context);
  };
  if (requested !== undefined && requested !== null && requested !== '') {
    const key = normalizeNetwork(requested);
    if (!key) {
      throw hold(
        'NETWORK_UNSUPPORTED',
        `network ${JSON.stringify(requested)} is not supported; use one of: ${NETWORK_ORDER.join(', ')}. ${NOTHING_WITHDRAWN}`,
      );
    }
    const network = NETWORKS[key];
    const config = await read(network);
    if (!config.enabled) throw hold('WITHDRAW_DISABLED', `${config.reason}. ${NOTHING_WITHDRAWN}`);
    return { network, config };
  }
  const reasons = [];
  for (const key of NETWORK_ORDER) {
    const network = NETWORKS[key];
    let config;
    try {
      config = await read(network);
    } catch (error) {
      if (error?.code !== 'NETWORK_NOT_LISTED') throw error;
      reasons.push(`${network.label}: not listed (${error.message})`);
      continue;
    }
    if (config.enabled) return { network, config };
    reasons.push(`${network.label}: ${config.reason}`);
  }
  throw hold(
    'NO_NETWORK_ENABLED',
    `${label} has no supported network with ${coin} withdrawals open on this account: ${reasons.join('; ')}. ${NOTHING_WITHDRAWN}`,
  );
}

/**
 * Decision 3: the amount keeps at most the token's decimals; the figure sent to the exchange (the amount, or
 * amount + fee in fee mode 'deducted') keeps at most the exchange's documented precision (and step).
 */
function checkPrecision(label, amount, network, config, feeMode, coin = 'USDT') {
  const deducted = feeMode === 'deducted';
  const decimals = tokenOf(network, coin).decimals;
  const sent = deducted ? addDecimal(amount, config.fee) : amount;
  const what = deducted
    ? `the amount ${amount} plus ${label}'s fee of ${config.fee} ${coin} is ${sent} ${coin}, the figure fundkit sends to ${label}; it`
    : `the amount ${amount}`;
  const limit = Math.min(config.precision ?? decimals, decimals);
  if (decimalPlaces(sent) > limit) {
    throw hold(
      'AMOUNT_TOO_PRECISE',
      `${what} has more than the ${limit} decimals ${label} accepts for a ${coin} withdrawal on ` +
        `${network.label}. ${NOTHING_WITHDRAWN}`,
    );
  }
  if (config.step && !multipleOf(sent, config.step)) {
    throw hold(
      'AMOUNT_TOO_PRECISE',
      `${what} is not a multiple of ${config.step} ${coin} (${label} ${config.stepField}). ${NOTHING_WITHDRAWN}`,
    );
  }
  if (deducted && decimalPlaces(amount) > decimals) {
    throw hold(
      'AMOUNT_TOO_PRECISE',
      `the amount ${amount} has more than the ${decimals} decimals of ${coin} on ${network.label}. ${NOTHING_WITHDRAWN}`,
    );
  }
}

/** Decisions 3 and 6: the figure sent to the exchange (amount + fee in fee mode 'deducted') at least the minimum. */
function checkMinimum(label, amount, network, config, feeMode, coin = 'USDT') {
  const deducted = feeMode === 'deducted';
  const sent = deducted ? addDecimal(amount, config.fee) : amount;
  if (compareDecimal(sent, config.minimum) < 0) {
    const what = deducted
      ? `${amount} ${coin} plus ${label}'s fee of ${config.fee} ${coin} (${sent} ${coin}, the figure fundkit sends to ${label}) is`
      : `${amount} ${coin} is`;
    throw hold(
      'WITHDRAW_BELOW_MINIMUM',
      `${what} below ${label}'s minimum withdrawal of ${config.minimum} ${coin} on ${network.label} ` +
        `(${config.minimumField}). ${NOTHING_WITHDRAWN}`,
    );
  }
}

function checkAvailable(label, amount, fee, available, source, coin = 'USDT') {
  const debit = addDecimal(amount, fee);
  if (compareDecimal(available.amount, debit) < 0) {
    throw hold(
      'WITHDRAW_EXCEEDS_AVAILABLE',
      `${amount} ${coin} and ${label}'s fee of ${fee} ${coin} (${debit} ${coin}) are more than the ${available.amount} ${coin} ` +
        `available in the ${label} ${source.label} account (${available.field}). Move ${coin} there first, for example ` +
        `with exchange_transfer. ${NOTHING_WITHDRAWN}`,
    );
  }
}

/**
 * withdraw_prepare (decisions 3, 4 and 6): reads the mode, the network configuration and the source account's
 * available USDT, and journals the plan as `prepared`. Sends nothing. Returns the answer body.
 */
export async function prepareWithdrawal({
  adapter,
  journal,
  exchange,
  amount,
  network: requested,
  hotWallet,
  makeChain = null,
  scrub = String,
  now = Date.now,
}) {
  const label = adapter.label;
  try {
    checkAmount(amount);
    const coin = coinOf(exchange);
    await adapter.checkAmount?.(amount);
    const context = await adapter.detect();
    const { network, config } = await chooseNetwork(adapter, context, exchange, requested);
    checkPrecision(label, amount, network, config, adapter.feeMode, coin);
    checkMinimum(label, amount, network, config, adapter.feeMode, coin);
    const source = adapter.source(context);
    const figure = await adapter.available(context);
    const available = { amount: figure.amount, field: figure.field, readAt: new Date(now()).toISOString() };
    checkAvailable(label, amount, config.fee, available, source, coin);
    // Spec "Hyperliquid and Aster in fundkit" v2, decision 23: the exchange's own limits read with the fee.
    adapter.checkLimits?.({ amount, config, network });
    // Decisions 11 and 14: an Aster withdrawal's second step (the Aster wallet's native coin for its fee, read now; a
    // shortfall holds and nothing is sent).
    const route = adapter.planRoute
      ? await adapter.planRoute({ network, amount, config, hotWallet, chain: makeChain(network) })
      : null;
    const plan = buildWithdrawalPlan({
      exchange,
      exchangeLabel: label,
      context,
      source,
      network,
      config,
      feeMode: adapter.feeMode,
      feeModeText: adapter.feeModeText,
      hotWallet,
      amount,
      available,
      route,
      now: now(),
    });
    journal.saveWithdrawal({
      version: 1,
      kind: 'withdrawal',
      withdrawalId: plan.withdrawalId,
      exchange,
      state: 'prepared',
      plan,
      createdAt: plan.createdAt,
    });
    return {
      status: 'planned',
      withdrawalId: plan.withdrawalId,
      plan,
      nothingWithdrawn: true,
      next:
        'Call withdraw_confirm with this withdrawalId, alone (not in a batch with other tool calls). It opens one ' +
        `confirmation card; nothing is sent unless the owner approves it. The plan expires at ${plan.expiresAt}.`,
    };
  } catch (error) {
    return holdAnswer(asHold(label, error, scrub), scrub);
  }
}

/** The adapter's answer for a sent (or possibly sent) withdrawal; never throws: a failure is unknown. */
async function safely(label, fn, scrub) {
  let outcome;
  try {
    outcome = await fn();
  } catch (error) {
    return {
      state: 'unknown',
      readFailed: true,
      exchangeText: `the ${label} call failed (${scrub(error?.message ?? String(error))})`,
    };
  }
  if (typeof outcome?.exchangeText !== 'string') return outcome;
  return { ...outcome, exchangeText: scrub(outcome.exchangeText) };
}

/**
 * The other intact withdrawal records of this exchange: the exchange ids and history row ids their outcomes rest
 * on (`claimed`: never a candidate twice), and those that may have been sent and are not resolved (`open`).
 */
function otherWithdrawals(journal, record) {
  const claimed = new Set();
  const open = [];
  for (const entry of journal.listWithdrawals()) {
    if (entry.id === record.withdrawalId) continue;
    const info = inspectWithdrawal(entry);
    if (!info.trusted || info.record.exchange !== record.exchange) continue;
    for (const id of [info.record.outcome?.exchangeId, info.record.outcome?.historyId]) {
      if (typeof id === 'string' && id !== '') claimed.add(id);
    }
    if (['journaled', 'unknown', 'pending'].includes(info.record.state)) open.push(info.record);
  }
  return { claimed, open };
}

/**
 * Decision 8: an exchange success is `arrived` only when the transaction with the exchange's hash, read on the
 * plan's network, succeeded and holds a USDT transfer from the plan's token contract to the hot wallet. No hash,
 * an unmined or unread transaction: pending with that note; a hash that does not pay the hot wallet: unknown.
 */
async function arrival(record, outcome, makeChain) {
  const { plan } = record;
  const label = plan.exchangeLabel;
  const hash = outcome.txHash ?? null;
  const base = { ...outcome, exchangeSuccess: true };
  if (!hash) {
    return {
      ...base,
      state: 'pending',
      note:
        `${label} reports the withdrawal as done, but gives no on-chain transaction hash` +
        `${outcome.txId ? ` (its transaction id is ${JSON.stringify(outcome.txId)}, not a 32-byte hash)` : ''}, so ` +
        'fundkit cannot confirm the arrival on chain yet.',
    };
  }
  const network = NETWORKS[plan.network.key];
  let receipt;
  try {
    const chain = makeChain(network);
    await chain.checkChainId();
    receipt = await chain.receipt(hash);
  } catch (error) {
    return {
      ...base,
      state: 'pending',
      note: `${label} reports the withdrawal as done (transaction ${hash}), but the chain was not read (${error?.message ?? error}).`,
    };
  }
  if (!receipt) {
    return {
      ...base,
      state: 'pending',
      note: `${label} reports the withdrawal as done, but transaction ${hash} is not mined on ${network.label} yet (no receipt from the RPC node).`,
    };
  }
  if (receipt.status !== 'success') {
    return {
      ...base,
      state: 'unknown',
      exchangeText: `${label} reports the withdrawal as done, but transaction ${hash} reverted on ${network.label}`,
    };
  }
  const paid = tokenTransfers(receipt, plan.token.contract).filter(
    (transfer) => transfer.to.toLowerCase() === plan.hotWallet.toLowerCase(),
  );
  if (paid.length === 0) {
    return {
      ...base,
      state: 'unknown',
      exchangeText:
        `${label} reports the withdrawal as done with transaction ${hash}, but that transaction holds no ${plan.token.symbol} ` +
        `transfer from ${plan.token.contract} to the hot wallet ${plan.hotWallet} on ${network.label}`,
    };
  }
  const units = paid.reduce((sum, transfer) => sum + transfer.value, 0n);
  return {
    ...base,
    state: 'arrived',
    arrivedAmount: formatUnits(units, plan.token.decimals),
    arrivedUnits: units.toString(),
    ...(paid.length > 1
      ? {
          note: `the transaction holds ${paid.length} ${plan.token.symbol} transfers to the hot wallet; their total is given`,
        }
      : {}),
    blockNumber: String(receipt.blockNumber),
  };
}

/** Decision 8: the answer for a withdrawal record in any state after `prepared`. */
export function withdrawalAnswer(record, adapter = null) {
  const { plan } = record;
  const label = plan.exchangeLabel ?? exchangeLabel(record.exchange);
  const outcome = record.outcome ?? {};
  const where = adapter?.whereToCheck ?? `the ${label} withdrawal history`;
  const base = {
    withdrawalId: record.withdrawalId,
    exchange: record.exchange,
    network: plan.network.key,
    hotWallet: plan.hotWallet,
    amount: plan.amount,
    fee: plan.fee,
    feeMode: plan.feeMode,
    ...(record.journaledAt ? { journaledAt: record.journaledAt } : {}),
    ...(outcome.exchangeId ? { exchangeId: outcome.exchangeId } : {}),
    ...(outcome.exchangeStatus ? { exchangeStatus: outcome.exchangeStatus } : {}),
    ...(outcome.exchangeCode ? { exchangeCode: outcome.exchangeCode } : {}),
    ...(outcome.exchangeText ? { exchangeText: outcome.exchangeText } : {}),
    ...(outcome.txHash
      ? { txHash: outcome.txHash, explorer: explorerLink(NETWORKS[plan.network.key], outcome.txHash) }
      : {}),
    ...(outcome.note ? { note: outcome.note } : {}),
    // Decision 14: an Aster withdrawal's step 2 (the Aster wallet to the hot wallet), once journaled.
    ...(record.step2?.tx
      ? {
          step2: {
            txHash: record.step2.tx.hash,
            explorer: explorerLink(NETWORKS[plan.network.key], record.step2.tx.hash),
            state: record.step2.state,
          },
        }
      : {}),
  };
  const coin = plan.token.symbol;
  const what = `${plan.amount} ${coin} from ${label} to the hot wallet ${plan.hotWallet} on ${plan.network.label}`;
  switch (record.state) {
    case 'declined':
      return {
        status: 'declined',
        ...base,
        nothingWithdrawn: true,
        message: `The owner declined or closed the card; this plan is final and was never sent. ${NOTHING_WITHDRAWN}`,
      };
    case 'held':
      return {
        status: 'held',
        error: record.held?.error ?? 'WITHDRAW_HELD',
        ...base,
        nothingWithdrawn: true,
        message: `${record.held?.message ?? 'a check after the approval stopped the withdrawal.'} This plan is final; prepare a new one if the withdrawal is still wanted.`,
      };
    case 'refused': {
      const cause =
        outcome.error === REFUSALS.permission
          ? ` The API key needs the ${label} permission "${outcome.permission}" (${PERMISSIONS_DOC}).`
          : outcome.action
            ? ` ${outcome.action} (${PERMISSIONS_DOC}).`
            : '';
      return {
        status: 'refused',
        error: outcome.error ?? REFUSALS.other,
        ...(outcome.permission ? { permission: outcome.permission } : {}),
        ...base,
        nothingWithdrawn: true,
        message: `${label} refused the withdrawal (${outcome.exchangeCode ?? 'refused'}: ${outcome.exchangeText ?? 'refused'}).${cause} ${NOTHING_WITHDRAWN}`,
      };
    }
    case 'pending': {
      if (typeof outcome.lastCheck === 'string') {
        // Decision 8: the latest check read no status from the exchange (its history does not list the withdrawal
        // yet, or the read failed). Say why; the earlier answer is not the exchange's current report.
        const { exchangeText: earlier, ...rest } = base;
        const why =
          outcome.lastCheckResult === 'not_listed'
            ? `${label}'s history does not list the withdrawal yet (${outcome.lastCheck})`
            : outcome.lastCheckResult === 'read_failed'
              ? `the ${label} read failed (${outcome.lastCheck})`
              : `the last check read no status from ${label} (${outcome.lastCheck})`;
        return {
          status: 'pending',
          ...rest,
          ...(earlier ? { earlierExchangeText: earlier } : {}),
          lastCheck: outcome.lastCheck,
          ...(outcome.lastCheckResult ? { lastCheckResult: outcome.lastCheckResult } : {}),
          ...(outcome.checkedAt ? { lastCheckAt: outcome.checkedAt } : {}),
          message:
            `${outcome.exchangeSuccess ? `${label} reported the withdrawal of ${what} as done earlier` : `${label} accepted the withdrawal of ${what}`}, ` +
            `but the latest check${outcome.checkedAt ? ` (${outcome.checkedAt})` : ''} read no status from ${label}: ${why}. ` +
            `Call withdraw_status with this withdrawalId later; ${NEVER_AGAIN}.`,
        };
      }
      return {
        status: 'pending',
        ...base,
        message:
          `${outcome.exchangeSuccess ? `${label} reports the withdrawal of ${what} as done; ${outcome.note ?? 'its arrival is not confirmed on chain yet.'}` : `${label} accepted the withdrawal of ${what} and reports it in progress (${outcome.exchangeText ?? 'pending'}).`} ` +
          `Call withdraw_status with this withdrawalId later; ${NEVER_AGAIN}.`,
      };
    }
    case 'failed':
      return {
        status: 'failed',
        ...base,
        ...(outcome.returned ? { fundsReturned: true } : {}),
        message:
          `${label} reports the withdrawal of ${what} as failed (status ${outcome.exchangeStatus}: ${outcome.exchangeText}` +
          `${outcome.reason ? `; reason: ${outcome.reason}` : ''}).` +
          (outcome.returned ? ` ${label} documents that the amount returns to the account balance.` : '') +
          ` Check ${where}; ${NEVER_AGAIN}.`,
      };
    case 'arrived':
      return {
        status: 'arrived',
        ...base,
        arrivedAmount: outcome.arrivedAmount,
        ...(outcome.fee ? { exchangeFee: outcome.fee } : {}),
        message:
          `${outcome.arrivedAmount} ${coin} arrived in the hot wallet ${plan.hotWallet} on ${plan.network.label} ` +
          `(transaction ${outcome.txHash}, read on chain)` +
          `${outcome.fee ? `; ${label}'s record shows a fee of ${outcome.fee} ${coin}` : ''}.`,
      };
    default: {
      const why =
        record.state === 'journaled'
          ? 'the answer to the withdraw call was never recorded'
          : (outcome.exchangeText ?? 'no documented answer');
      return {
        status: 'unknown',
        ...base,
        message:
          `fundkit cannot tell whether ${label} withdrew ${what} (${why}). Check ${where} and the hot wallet on ` +
          `${plan.network.label}, and call withdraw_status with this withdrawalId (${UNKNOWN_DOC}); ${NEVER_AGAIN}.`,
      };
    }
  }
}

/** The answer for a prepared record (nothing sent): still confirmable, or expired. */
function preparedAnswer(record, now) {
  const { plan } = record;
  const expired = isExpired(plan, now);
  return {
    status: expired ? 'expired' : 'prepared',
    withdrawalId: record.withdrawalId,
    exchange: record.exchange,
    network: plan.network.key,
    amount: plan.amount,
    expiresAt: plan.expiresAt,
    nothingWithdrawn: true,
    message: expired
      ? `The plan expired at ${plan.expiresAt} without an approval. ${NOTHING_WITHDRAWN} Prepare a new one if the withdrawal is still wanted.`
      : `The plan is not confirmed yet; withdraw_confirm can open its card until ${plan.expiresAt}. ${NOTHING_WITHDRAWN}`,
  };
}

function corruptAnswer(journal, withdrawalId, info) {
  return {
    status: 'unknown',
    error: 'WITHDRAWAL_CORRUPT',
    withdrawalId,
    damage: info.damage,
    unverified: info.unverified,
    message:
      `the journal record of withdrawal ${withdrawalId} in ${journal.withdrawalsDir} fails its checks, so fundkit does ` +
      `not use it; it may have been sent. Check the exchange's withdrawal history (${DAMAGED_DOC}); ${NEVER_AGAIN}.`,
  };
}

/** The record of `withdrawalId` and what it can be trusted for, or an answer for a missing or damaged one. */
function load(journal, withdrawalId) {
  const entry = journal.readWithdrawal(withdrawalId);
  if (!entry) {
    return {
      answer: {
        error: 'WITHDRAWAL_UNKNOWN',
        message: `no withdrawal ${withdrawalId} in ${journal.withdrawalsDir}`,
      },
    };
  }
  const info = inspectWithdrawal(entry);
  if (!info.trusted) return { answer: corruptAnswer(journal, withdrawalId, info) };
  return { record: info.record };
}

/**
 * Decision 14: step 2 of an Aster withdrawal once journaled: `arrived` only when its receipt shows the USDT Transfer
 * from the Aster wallet to the hot wallet (the amount read on chain); pending while it is not mined; unknown otherwise.
 */
async function stepTwoOutcome(record, makeChain) {
  const { plan, step2 } = record;
  const network = NETWORKS[plan.network.key];
  const hash = step2.tx.hash;
  const base = { ...record.outcome, step2Hash: hash };
  let receipt;
  try {
    const chain = makeChain(network);
    await chain.checkChainId();
    receipt = await chain.receipt(hash);
  } catch (error) {
    return {
      ...base,
      state: 'pending',
      note: `step 2 (${hash}) was not read on ${network.label} (${errorText(error)}).`,
    };
  }
  if (!receipt) {
    return {
      ...base,
      state: 'pending',
      note: `step 2 (${hash}) from the Aster wallet is not mined on ${network.label} yet.`,
    };
  }
  const paid = tokenTransfers(receipt, plan.token.contract).filter(
    (transfer) =>
      transfer.from.toLowerCase() === plan.route.wallet.toLowerCase() &&
      transfer.to.toLowerCase() === plan.hotWallet.toLowerCase(),
  );
  if (receipt.status !== 'success' || paid.length === 0) {
    return {
      ...base,
      state: 'unknown',
      exchangeText:
        receipt.status === 'reverted'
          ? `step 2 (${hash}) reverted on ${network.label}: the USDT stays in the Aster wallet ${plan.route.wallet}; fundkit never sends step 2 again`
          : `step 2 (${hash}) holds no ${plan.token.symbol} Transfer from the Aster wallet to the hot wallet`,
    };
  }
  const units = paid.reduce((sum, transfer) => sum + transfer.value, 0n);
  return {
    ...base,
    state: 'arrived',
    txHash: hash,
    arrivedAmount: formatUnits(units, plan.token.decimals),
    arrivedUnits: units.toString(),
    blockNumber: String(receipt.blockNumber),
  };
}

/**
 * Decision 14: an Aster withdrawal whose step 1 Aster reports as done: its arrival in the Aster wallet proved on chain
 * (the transaction of Aster's txHash, succeeded, with a USDT Transfer to the Aster wallet), then step 2 of the arrived
 * amount from the Aster wallet to the hot wallet, sent once (src/wallet-transfer.mjs). Returns the outcome to journal.
 */
async function asterStepTwo({ journal, record, outcome, adapter, makeChain, scrub, now }) {
  const { plan } = record;
  const network = NETWORKS[plan.network.key];
  const hash = outcome.txHash ?? null;
  const base = { ...outcome, exchangeSuccess: true };
  if (!hash) {
    return {
      ...base,
      state: 'pending',
      note: `${adapter.label} reports step 1 as done without a transaction hash yet.`,
    };
  }
  let receipt;
  const chain = makeChain(network);
  try {
    await chain.checkChainId();
    receipt = await chain.receipt(hash);
  } catch (error) {
    return {
      ...base,
      state: 'pending',
      note: `step 1 (${hash}) was not read on chain (${errorText(error)}).`,
    };
  }
  if (!receipt) {
    return { ...base, state: 'pending', note: `step 1 (${hash}) is not mined on ${network.label} yet.` };
  }
  const arrived = tokenTransfers(receipt, plan.token.contract).filter(
    (transfer) => transfer.to.toLowerCase() === plan.route.wallet.toLowerCase(),
  );
  if (receipt.status !== 'success' || arrived.length === 0) {
    return {
      ...base,
      state: 'unknown',
      exchangeText: `${adapter.label} reports step 1 as done with ${hash}, but that transaction pays no ${plan.token.symbol} to the Aster wallet ${plan.route.wallet}`,
    };
  }
  const units = arrived.reduce((sum, transfer) => sum + transfer.value, 0n);
  const step1 = {
    txHash: hash,
    arrivedUnits: units.toString(),
    arrivedAmount: formatUnits(units, plan.token.decimals),
  };
  // The proof of step 1 is journaled first; step 2 is then sent once from the Aster wallet.
  const proved = {
    ...record,
    state: 'pending',
    outcome: { ...base, state: 'pending', step1, checkedAt: new Date(now()).toISOString() },
  };
  journal.saveWithdrawal(proved);
  const signer = await adapter.walletSigner?.();
  if (!signer || signer.wallets?.aster?.address !== plan.route.wallet) {
    return {
      ...proved.outcome,
      note: 'step 1 arrived in the Aster wallet; step 2 waits for the signer of the Aster wallet.',
    };
  }
  try {
    const sent = await sendWalletStep({
      journal,
      chain,
      network,
      token: plan.token,
      wallet: plan.route.wallet,
      to: plan.hotWallet,
      amountUnits: units,
      signer,
      owner: { withdrawalId: record.withdrawalId, planHash: plan.hash },
      load: async () => {
        const current = load(journal, record.withdrawalId);
        return current.record && current.record.plan.hash === plan.hash ? current.record : null;
      },
      save: (next) => journal.saveWithdrawal(next),
      read: () => journal.readWithdrawal(record.withdrawalId)?.text ?? null,
      now,
    });
    return {
      ...proved.outcome,
      note: `step 1 arrived in the Aster wallet (${step1.arrivedAmount} ${plan.token.symbol}); step 2 to the hot wallet was ${sent.state === 'broadcast' ? 'sent' : 'signed, its broadcast outcome unknown'} (${sent.hash}).`,
    };
  } catch (error) {
    return {
      ...proved.outcome,
      note: `step 1 arrived in the Aster wallet, but step 2 was not sent now: ${scrub(error?.message ?? String(error))}. withdraw_status tries it again.`,
    };
  }
}

/** Resolve a sent record by the adapter (and the chain on an exchange success); saves and answers. Never sends. */
async function resolveRecord({ journal, record, adapter, makeChain, scrub, now }) {
  if (record.plan.route?.kind === 'aster' && record.step2 && record.step2.state !== 'reserved') {
    // Decision 14: step 2 is journaled; only its receipt decides now.
    const outcome = await stepTwoOutcome(record, makeChain);
    const updated = {
      ...record,
      state: outcome.state,
      outcome: { ...outcome, checkedAt: new Date(now()).toISOString() },
    };
    journal.saveWithdrawal(updated);
    return withdrawalAnswer(updated, adapter);
  }
  let outcome = await safely(
    adapter.label,
    () => adapter.resolve(record, otherWithdrawals(journal, record)),
    scrub,
  );
  if (outcome.state === 'success' && record.plan.route?.kind === 'aster') {
    outcome = await asterStepTwo({ journal, record, outcome, adapter, makeChain, scrub, now });
    const current = load(journal, record.withdrawalId);
    const saved = current.record ?? record;
    const updated = {
      ...saved,
      state: outcome.state,
      outcome: { ...outcome, checkedAt: new Date(now()).toISOString() },
    };
    journal.saveWithdrawal(updated);
    return withdrawalAnswer(updated, adapter);
  }
  if (outcome.state === 'success') outcome = await arrival(record, outcome, makeChain);
  const checkedAt = new Date(now()).toISOString();
  let updated;
  if (
    outcome.state === 'unknown' &&
    record.state === 'pending' &&
    (outcome.readFailed || outcome.notListed)
  ) {
    // A documented pending state stays pending while the exchange cannot be read or does not list the withdrawal
    // (yet); an undocumented status, or a hash that does not pay the hot wallet, is unknown. The reason of this
    // check (redacted by `safely`) is kept for the answer (decision 8); a later status read replaces the outcome.
    updated = {
      ...record,
      outcome: {
        ...record.outcome,
        checkedAt,
        lastCheck: outcome.exchangeText,
        lastCheckResult: outcome.readFailed ? 'read_failed' : 'not_listed',
      },
    };
  } else {
    updated = {
      ...record,
      state: outcome.state,
      outcome: {
        ...(record.outcome?.exchangeId ? { exchangeId: record.outcome.exchangeId } : {}),
        ...outcome,
        checkedAt,
      },
    };
  }
  journal.saveWithdrawal(updated);
  return withdrawalAnswer(updated, adapter);
}

/**
 * withdraw_status: a final state as journaled; a sent record not yet final is resolved by the adapter (by its
 * client id or a history match) and, on the exchange's success, on chain. Never sends.
 */
export async function withdrawalStatus({
  journal,
  withdrawalId,
  adapterFor,
  makeChain,
  scrub = String,
  now = Date.now,
}) {
  const loaded = load(journal, withdrawalId);
  if (loaded.answer) return loaded.answer;
  const { record } = loaded;
  if (record.state === 'prepared') return preparedAnswer(record, now());
  if (!['journaled', 'pending', 'unknown'].includes(record.state)) return withdrawalAnswer(record);
  const release = journal.withdrawalLock(withdrawalId);
  if (!release) {
    return {
      ...withdrawalAnswer(record),
      busy: true,
      note: 'another call holds this withdrawal now; its state was not read again. Call withdraw_status again.',
    };
  }
  try {
    const resolved = await adapterFor(record.exchange);
    if (resolved.needed) {
      return {
        ...resolved.needed,
        withdrawalId,
        journaledState: record.state,
        message: `${resolved.needed.message}. The withdrawal is journaled; its state is read once the ${exchangeLabel(record.exchange)} keys are connected. ${NEVER_AGAIN}.`,
      };
    }
    const again = load(journal, withdrawalId);
    if (again.answer) return again.answer;
    return await resolveRecord({
      journal,
      record: again.record,
      adapter: resolved.adapter,
      makeChain,
      scrub,
      now,
    });
  } finally {
    release();
  }
}

/**
 * withdraw_confirm. `ask(plan)` shows the card ('approved', 'declined', 'dismissed', 'no-answer'; may throw a
 * hold); `hotWallet()` the signer's current address (EIP-55) or null. A record that is not `prepared` is never
 * sent: its answer (a sent one is resolved as withdraw_status does).
 */
export async function confirmWithdrawal({
  journal,
  withdrawalId,
  adapterFor,
  ask,
  hotWallet,
  makeChain,
  scrub = String,
  now = Date.now,
}) {
  const loaded = load(journal, withdrawalId);
  if (loaded.answer) return loaded.answer;
  const release = journal.withdrawalLock(withdrawalId);
  if (!release) {
    return {
      error: 'WITHDRAWAL_BUSY',
      withdrawalId,
      message:
        'another call holds this withdrawal (its card may be open); nothing more was sent. Answer that card or wait.',
    };
  }
  let journaled = null;
  let adapter = null;
  try {
    const again = load(journal, withdrawalId);
    if (again.answer) return again.answer;
    const { record } = again;
    if (record.state !== 'prepared') {
      if (
        UNSENT_STATES.includes(record.state) ||
        !['journaled', 'pending', 'unknown'].includes(record.state)
      ) {
        return withdrawalAnswer(record);
      }
      const resolved = await adapterFor(record.exchange);
      if (resolved.needed) {
        return {
          ...withdrawalAnswer(record),
          note: `${NEVER_AGAIN}; its state is read once the keys are connected.`,
        };
      }
      return await resolveRecord({ journal, record, adapter: resolved.adapter, makeChain, scrub, now });
    }
    const { plan } = record;
    if (isExpired(plan, now())) return preparedAnswer(record, now());
    const resolved = await adapterFor(record.exchange);
    if (resolved.needed) return { ...resolved.needed, withdrawalId };
    adapter = resolved.adapter;
    const label = adapter.label;

    let answer;
    try {
      answer = await ask(plan);
    } catch (error) {
      if (isHold(error)) return holdAnswer(error, scrub);
      throw error;
    }
    // Under the lock, the record must still be this plan's intact prepared one; never overwrite another.
    const current = load(journal, withdrawalId);
    if (current.answer) return current.answer;
    if (current.record.state !== 'prepared' || current.record.plan.hash !== plan.hash) {
      return withdrawalAnswer(current.record);
    }
    const at = new Date(now()).toISOString();
    if (answer === 'declined' || answer === 'dismissed') {
      const declined = { ...record, state: 'declined', card: { answer, at } };
      journal.saveWithdrawal(declined);
      return withdrawalAnswer(declined);
    }
    if (answer !== 'approved') {
      return {
        status: 'unanswered',
        withdrawalId,
        nothingWithdrawn: true,
        expiresAt: plan.expiresAt,
        message: `The card got no answer, so nothing was sent. ${NOTHING_WITHDRAWN} The plan stays confirmable until ${plan.expiresAt}: call withdraw_confirm again to show the card again.`,
      };
    }

    const held = (error) => {
      const stopped = asHold(label, error, scrub);
      const final = {
        ...record,
        state: 'held',
        card: { answer, at },
        held: { error: stopped.code, message: stopped.message },
      };
      journal.saveWithdrawal(final);
      return withdrawalAnswer(final);
    };
    // 1. The expiry check.
    if (isExpired(plan, now())) {
      return held(
        hold(
          'PLAN_EXPIRED',
          `the plan expired at ${plan.expiresAt} before the approval arrived. ${NOTHING_WITHDRAWN}`,
        ),
      );
    }
    const releaseExchange = journal.withdrawalExchangeLock(record.exchange);
    if (!releaseExchange) {
      return held(
        hold(
          'WITHDRAW_BUSY',
          `another ${label} withdrawal is being sent by fundkit now. ${NOTHING_WITHDRAWN}`,
        ),
      );
    }
    try {
      // 2. A fresh read of the enabled flag, the fee and the available USDT.
      let context;
      let config;
      let figure;
      try {
        context = await adapter.detect();
        if (context.mode !== plan.mode) {
          throw hold(
            'ACCOUNT_MODE_CHANGED',
            `the ${label} account mode is now ${context.modeText}, not ${plan.modeText} as planned. ${NOTHING_WITHDRAWN}`,
          );
        }
        config = await adapter.config(NETWORKS[plan.network.key], context);
        if (!config.enabled) throw hold('WITHDRAW_DISABLED', `${config.reason}. ${NOTHING_WITHDRAWN}`);
        if (config.chain !== plan.network.exchangeChain) {
          throw hold(
            'WITHDRAW_CONFIG_CHANGED',
            `${label} now names the chain ${JSON.stringify(config.chain)}, not ${JSON.stringify(plan.network.exchangeChain)} as planned. ${NOTHING_WITHDRAWN}`,
          );
        }
        // A higher fee holds; in fee mode 'deducted' the fee is part of the figure sent, so any change holds.
        const feeChange = compareDecimal(config.fee, plan.fee);
        if (feeChange > 0 || (feeChange < 0 && plan.feeMode === 'deducted')) {
          throw hold(
            'WITHDRAW_FEE_CHANGED',
            `${label}'s withdrawal fee on ${plan.network.label} is now ${config.fee} ${plan.token.symbol}, ` +
              `${feeChange > 0 ? 'above' : 'below'} the ${plan.fee} ${plan.token.symbol} of the plan` +
              `${plan.feeMode === 'deducted' ? ` (fundkit sends the amount plus the plan's fee, ${plan.debit} ${plan.token.symbol})` : ''}. ${NOTHING_WITHDRAWN}`,
          );
        }
        figure = await adapter.available(context);
        checkAvailable(label, plan.amount, config.fee, figure, adapter.source(context), plan.token.symbol);
        adapter.checkLimits?.({ amount: plan.amount, config, network: NETWORKS[plan.network.key] });
        // Decision 11: before step 1 of an Aster withdrawal, the Aster wallet's native coin covers step 2's fee.
        if (plan.route && adapter.recheckRoute) {
          await adapter.recheckRoute(plan, { chain: makeChain(NETWORKS[plan.network.key]) });
        }
      } catch (error) {
        return held(error);
      }
      // 3. The hot-wallet address check.
      let address;
      try {
        address = await hotWallet();
      } catch (error) {
        return held(error);
      }
      if (address !== plan.hotWallet) {
        return held(
          hold(
            address === null ? 'HOT_WALLET_LOCKED' : 'HOT_WALLET_CHANGED',
            address === null
              ? `the hot-wallet signer is not running, so fundkit cannot check the destination. ${NOTHING_WITHDRAWN}`
              : `the hot wallet is now ${address}, not ${plan.hotWallet} as planned. ${NOTHING_WITHDRAWN}`,
          ),
        );
      }
      if (isExpired(plan, now())) {
        return held(
          hold(
            'PLAN_EXPIRED',
            `the plan expired at ${plan.expiresAt} during the checks. ${NOTHING_WITHDRAWN}`,
          ),
        );
      }
      // 4. The journal write; 5. one call to the exchange.
      journaled = {
        ...record,
        state: 'journaled',
        card: { answer, at },
        journaledAt: new Date(now()).toISOString(),
        clientId: adapter.clientIdFor(withdrawalId),
        checks: { fee: config.fee, available: { amount: figure.amount, field: figure.field } },
      };
      journal.saveWithdrawal(journaled);
      const outcome = await safely(label, () => adapter.send(journaled, context), scrub);
      const sent = {
        ...journaled,
        state: outcome.state,
        outcome: { ...outcome, checkedAt: new Date(now()).toISOString() },
      };
      journal.saveWithdrawal(sent);
      return withdrawalAnswer(sent, adapter);
    } finally {
      releaseExchange();
    }
  } catch (error) {
    if (journaled) {
      const why = `fundkit could not record the answer: ${scrub(error?.message ?? String(error))}`;
      return withdrawalAnswer(
        { ...journaled, state: 'unknown', outcome: { state: 'unknown', exchangeText: why } },
        adapter,
      );
    }
    return holdAnswer(asHold(adapter?.label ?? exchangeLabel(loaded.record.exchange), error, scrub), scrub);
  } finally {
    release();
  }
}
