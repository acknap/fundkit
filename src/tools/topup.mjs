// topup_prepare, topup_confirm and topup_status.
//
// prepare  reads the destination network, its deposit address and minimum from the exchange
//          account, and the hot wallet's on-chain USDT balance, then journals a plan.
// confirm  shows exactly one card; only on approval it checks expiry, re-reads the deposit
//          address (it must be identical), takes the hot wallet's lock for the chain, signs,
//          journals the signed transaction (fsync) and broadcasts it once. A plan with a journaled
//          transaction is never signed or sent again, and no plan is signed while another plan's
//          (intact) journaled transaction on the same wallet and chain has a nonce the chain has not
//          used.
// status   reads the receipt and the exchange's deposit record matched by transaction hash.
//
// Decision 13 (spec v5): a damaged journal record blocks only its own plan (never signed or sent
// again, answered as possibly sent) and contributes nothing to nonce accounting; every result of the
// three tools carries `journalWarning` listing the damaged records until the owner resolves them.

import { parseTransaction, decodeFunctionData, erc20Abi, keccak256 } from 'viem';
import { compareDecimal, formatUnits, parseAmount } from '../amount.mjs';
import { askApproval } from '../card.mjs';
import {
  tokenTransfers,
  errorText,
  gasLimitFor,
  isInsufficientFunds,
  maxNetworkFee,
  NATIVE_DECIMALS,
  nodeText,
} from '../chain.mjs';
import { depositProblems } from '../cctp.mjs';
import {
  EXCHANGE_CHOICES,
  exchangeLabel,
  isWalletExchange,
  normalizeExchange,
} from '../credentials/exchanges.mjs';
import { hold, isHold } from '../errors.mjs';
import { redact } from '../log.mjs';
import { coinOf, NETWORKS, explorerLink, tokenOf } from '../networks.mjs';
import { buildPlan, canonicalJson, isExpired, isPlanId } from '../plan.mjs';
import { inspectRecord, JOURNALED_HASH_SOURCE, planTokenContract, TX_STATES } from '../record.mjs';
import { chooseNetwork } from '../venues/choose.mjs';
import { CCTP_GAS_LIMIT } from '../venues/hyperliquid.mjs';
import { sendWalletStep } from '../wallet-transfer.mjs';
import { LOOKUP_MARGIN_MS, sameHash } from '../venues/common.mjs';

const NOTHING_SENT = 'Nothing was sent.';
/** topup_status `failed`: what the receipt says, never a claim about what moved (X1). */
const REVERTED = 'the receipt for this hash reports the transaction reverted; verify on the explorer link';
/** Where the owner's procedure for a wallet held by an unresolved transaction is documented. */
const UNBLOCK = 'docs/troubleshooting.md, section "Unblocking a held wallet"';
/** Where the owner's procedure for a wallet lock that does not clear is documented (X2). */
const STUCK_LOCK = 'docs/troubleshooting.md, section "A wallet lock that will not clear"';
/** Where the owner's procedure for a damaged journal record is documented (decision 13). */
const HALT = 'docs/troubleshooting.md, section "A damaged journal record"';
/** Before acting on a damaged record's hash, the owner checks it on the explorer (decision 13). */
const CHECK_EXPLORER =
  'Check the recorded hash on the explorer before acting on it: it is not verified, and a signed transaction that no ' +
  'node shows now may still be mined later.';

/** D-C1 (spec v3): how the agent calls topup_confirm so that the client shows the card. */
export const CONFIRM_ALONE = 'Call topup_confirm alone, never in the same batch as other tool calls';

/** How long a confirm waits for another confirm on the same wallet and chain (signing, broadcast). */
const WALLET_LOCK_WAIT_MS = 30_000;
/** Spec "Hyperliquid and Aster in fundkit" v2, decision 13: how long topup_confirm waits for step 1's receipt. */
const ASTER_STEP_WAIT_MS = 90_000;

function holdBody(error, extra = {}) {
  return {
    error: error.code,
    hold: true,
    message: error.message,
    nothingSent: true,
    ...(error.blockingPlan ? { blockingPlan: error.blockingPlan } : {}),
    ...(error.unblock ? { unblock: error.unblock } : {}),
    ...extra,
  };
}

export function createTopupTools({
  server,
  credentials,
  journal,
  makeVenue,
  makeChain,
  now,
  log,
  walletLockWaitMs = WALLET_LOCK_WAIT_MS,
  asterStepWaitMs = ASTER_STEP_WAIT_MS,
  // Phase B, decision 7 (src/tools/transfer.mjs): what a plan with thenToTrading records at prepare, and the
  // automatic transfer once topup_status sees the final credit.
  planThen = null,
  afterCredit = null,
}) {
  /** A hold, or an unexpected error turned into a plain refusal (with secret values redacted). */
  function refusal(error, extra = {}) {
    if (isHold(error)) return holdBody(error, extra);
    const message = redact(errorText(error), credentials.values());
    log(`unexpected error: ${message}`);
    return {
      error: error?.code && typeof error.code === 'string' ? error.code : 'UNEXPECTED_ERROR',
      message: `${message}. ${NOTHING_SENT}`,
      nothingSent: true,
      ...extra,
    };
  }

  /** The exchange's API client and adapter, or a CREDENTIALS_NEEDED body. */
  async function venueFor(exchange, resume) {
    const keys = await credentials.keysFor(exchange);
    if (!keys) {
      // The exchange's own Doppler value refused: that refusal is the answer (follow-ups, decision 5).
      const refused = credentials.refusal?.(exchange) ? { code: 'DOPPLER_VALUE_REFUSED' } : {};
      return {
        needed: credentials.credentialsNeeded([exchange], {
          resume,
          why: credentials.lastProblem ?? undefined,
          ...refused,
        }),
      };
    }
    return { venue: await makeVenue(exchange, keys) };
  }

  /** The running signer, or a HOT_WALLET_LOCKED body pointing to the Doppler card. */
  async function signerFor(exchange, resume) {
    const signer = await credentials.ensureSigner();
    if (signer) return { signer };
    return {
      locked: {
        error: 'HOT_WALLET_LOCKED',
        hold: true,
        nothingSent: true,
        message: credentials.hasDoppler()
          ? 'The hot-wallet signer is not running (it stopped or could not load the key). Connect the Doppler ' +
            'Service Token again.'
          : "This session has no Doppler Service Token, and fundkit's separate signer process reads the " +
            'hot-wallet key from Doppler. Connect the Doppler Service Token first, even if the exchange keys ' +
            'were entered manually.',
        then: {
          tool: 'fundkit_credentials',
          arguments: { provider: 'doppler', exchanges: [exchange], resume },
        },
        resume,
        next: 'Call `then` now (it opens one private card for the Doppler Service Token).',
      },
    };
  }

  /** Exchange call wrapper: a ccxt error becomes a plain hold (secret values redacted). */
  async function fromExchange(label, what, fn) {
    try {
      return await fn();
    } catch (error) {
      if (isHold(error)) throw error;
      const message = redact(errorText(error), credentials.values());
      throw hold('EXCHANGE_ERROR', `${label} could not ${what}: ${message}`);
    }
  }

  async function prepare(args) {
    const exchange = normalizeExchange(args.exchange);
    if (!exchange) {
      return {
        error: 'UNKNOWN_EXCHANGE',
        hold: true,
        message: `exchange must be one of: ${EXCHANGE_CHOICES}`,
        nothingSent: true,
      };
    }
    const resume = { tool: 'topup_prepare', arguments: { ...args } };
    // Validate the amount's form before any read (exact decimals are checked per network below).
    try {
      parseAmount(args.amount, 78);
    } catch (error) {
      return refusal(error);
    }
    const { venue, needed } = await venueFor(exchange, resume);
    if (needed) return needed;
    const { signer, locked } = await signerFor(exchange, resume);
    if (locked) return locked;
    try {
      const label = exchangeLabel(exchange);
      await fromExchange(label, 'check the API key', () => venue.keyCheck());
      const coin = coinOf(exchange);
      const { network, status: networkStatus } = await fromExchange(label, `read its ${coin} networks`, () =>
        chooseNetwork(venue, args.network),
      );
      // Spec "Hyperliquid and Aster in fundkit" v2, decisions 7 and 8: the plan's token (USDT, or USDC for Hyperliquid).
      const token = tokenOf(network, coin);
      if (!token) {
        throw hold(
          'NETWORK_UNSUPPORTED',
          `${label} takes ${coin} on ${network.label}, which fundkit does not list`,
        );
      }
      const amountUnits = parseAmount(args.amount, token.decimals);
      const dust = depositRules(label, network, networkStatus, args.amount, coin);
      const deposit = await fromExchange(label, 'read the deposit address', () =>
        venue.depositAddress(network),
      );
      // A minimum the address read publishes (Gate, WhiteBIT) applies as well: the higher one holds.
      const minimum = higherMinimum(networkStatus.minimum, deposit.minimum);
      depositRules(label, network, { ...networkStatus, minimum }, args.amount, coin);
      // Decision 7: the trading account the credited USDT will move to, read now (mode fails closed). On unless
      // the caller passes thenToTrading false (topup-auto-transfer spec, decision 1).
      // Hyperliquid and Aster: no automatic transfer (Hyperliquid needs none; an Aster credit names its account).
      const thenToTrading =
        args.thenToTrading !== false && planThen && !isWalletExchange(exchange)
          ? await planThen(exchange, deposit)
          : null;
      if (deposit.address.toLowerCase() === signer.address.toLowerCase()) {
        throw hold(
          'ADDRESS_IS_HOT_WALLET',
          `${label} returned the hot wallet's own address as the deposit address`,
        );
      }
      const chain = makeChain(network);
      await chain.checkChainId();
      await checkDecimals(chain, network, token);
      const balance = await chain.tokenBalance(signer.address, token);
      if (amountUnits > balance) {
        throw hold(
          'INSUFFICIENT_BALANCE',
          `the hot wallet ${signer.address} holds ${formatUnits(balance, token.decimals)} ${coin} on ` +
            `${network.label}, less than ${args.amount} ${coin}`,
        );
      }
      // Spec "Hyperliquid and Aster in fundkit" v2, decisions 10, 11 and 18 (d): the route of a wallet exchange (the
      // Circle fee of a Hyperliquid deposit; the Aster wallet's step 2 and its native coin), read before the card.
      const route = venue.planRoute
        ? await fromExchange(label, 'read its route', () =>
            venue.planRoute({
              network,
              token,
              amount: args.amount,
              amountUnits,
              chain,
              hotWallet: signer.address,
            }),
          )
        : null;
      // Spec v3, D-G1/D-G2: the network fee and the native coin to pay it, or no plan.
      const fee =
        route?.kind === 'cctp'
          ? await cctpNetworkFee(chain)
          : await networkFee(chain, network, {
              hotWallet: signer.address,
              to: deposit.address,
              amountUnits,
              token,
            });
      const native = await chain.nativeBalance(signer.address);
      if (native < fee.maxFee) {
        throw insufficientGas(
          network,
          signer.address,
          native,
          fee.maxFee,
          'Top it up and prepare the plan again.',
        );
      }
      const plan = buildPlan({
        exchange,
        exchangeLabel: label,
        network,
        hotWallet: signer.address,
        deposit,
        amount: args.amount,
        amountUnits,
        balance: formatUnits(balance, token.decimals),
        gas: {
          symbol: network.nativeSymbol,
          balance: formatUnits(native, NATIVE_DECIMALS),
          estimatedFee: formatUnits(fee.maxFee, NATIVE_DECIMALS),
          enough: true,
        },
        minimum,
        dust,
        tokenContractNote: networkStatus.contractUnconfirmed
          ? `Token contract not confirmed by ${label}.`
          : null,
        thenToTrading,
        token,
        route,
        now: now(),
      });
      journal.save({ version: 1, state: 'prepared', plan });
      log(`plan ${plan.planId} prepared: ${plan.amount} ${coin} to ${exchange} on ${network.key}`);
      return {
        status: 'planned',
        plan,
        next:
          'Show the owner every plan field (amount, exchange, network, deposit address with its source and ' +
          `read time, hot-wallet ${coin} balance on the plan network, hot-wallet native coin and network fee, ` +
          'minimum, dust threshold if any, expiry), then call topup_confirm with plan.planId. ' +
          'fundkit opens one confirmation card; only the owner approves it. ' +
          `${CONFIRM_ALONE}; the card stays open until ${plan.expiresAt} (plan.expiresAt).`,
      };
    } catch (error) {
      return refusal(error);
    }
  }

  /**
   * The fee strategy for the plan's transfer (spec v3 keeps it): {fees, gasLimit, maxFee} with the
   * node's fees, gas limit = estimate x 1.2 and maxFee = gasLimit x maxFeePerGas (or x gasPrice), in
   * wei. A failed estimate is GAS_ESTIMATE_FAILED.
   */
  async function networkFee(chain, network, { hotWallet, to, amountUnits, token = null }) {
    const fees = await chain.fees();
    let estimate;
    try {
      estimate = await chain.estimateTransferGas({ from: hotWallet, to, amountUnits, token });
    } catch (estimateError) {
      throw gasHold('GAS_ESTIMATE_FAILED', 'the network fee estimate failed', estimateError, network, {
        hotWallet,
      });
    }
    const gasLimit = gasLimitFor(estimate);
    return { fees, gasLimit, maxFee: maxNetworkFee(gasLimit, fees) };
  }

  /**
   * Decision 18: the fee strategy of the CCTP deposit. Its call carries the signer's authorization, so it is not
   * estimated: the fixed gas limit CCTP_GAS_LIMIT (more than twice what real deposits used) x the node's fees.
   */
  async function cctpNetworkFee(chain) {
    const fees = await chain.fees();
    return { fees, gasLimit: CCTP_GAS_LIMIT, maxFee: maxNetworkFee(CCTP_GAS_LIMIT, fees) };
  }

  /** INSUFFICIENT_GAS (D-G2, D-G3): the balance, the required fee and the coin, in plain words. */
  function insufficientGas(network, hotWallet, native, maxFee, then) {
    const symbol = network.nativeSymbol;
    return hold(
      'INSUFFICIENT_GAS',
      `the hot wallet ${hotWallet} holds ${formatUnits(native, NATIVE_DECIMALS)} ${symbol} on ` +
        `${network.label}, less than the network fee of up to ${formatUnits(maxFee, NATIVE_DECIMALS)} ` +
        `${symbol} this transfer needs (paid in ${symbol}). ${NOTHING_SENT} ${then}`,
    );
  }

  /**
   * The higher of two deposit minimums ({known, value, field}): a known one over an unknown one,
   * and of two known ones the larger (exact decimals). `extra` (from the address read) is optional.
   */
  function higherMinimum(base, extra) {
    if (!extra?.known) return base;
    if (!base.known || compareDecimal(extra.value, base.value) > 0) return extra;
    return base;
  }

  /**
   * The exchange's published deposit rules for `amount` on `network` (exact decimals): a hold below
   * the minimum or at or below the dust threshold. Returns the dust threshold (or null).
   */
  function depositRules(label, network, networkStatus, amount, coin = 'USDT') {
    if (networkStatus.minimum.known && compareDecimal(amount, networkStatus.minimum.value) < 0) {
      throw hold(
        'BELOW_DEPOSIT_MINIMUM',
        `${label} credits ${coin} deposits on ${network.label} from ${networkStatus.minimum.value} ${coin} ` +
          `(${networkStatus.minimum.field}); ${amount} ${coin} is below it`,
      );
    }
    const dust = networkStatus.dust ?? null;
    if (dust && compareDecimal(amount, dust.value) <= 0) {
      throw hold(
        'BELOW_DEPOSIT_DUST',
        `${label} reports ${dust.field} ${dust.value} ${coin} on ${network.label}; ${amount} ${coin} is at ` +
          `or below it. ${label} documents no meaning for that field, so it is not the minimum, but ` +
          'fundkit does not send at or below it',
      );
    }
    return dust;
  }

  /**
   * After approval: the network's deposit status read again (enabled, minimum, dust, memo flag) with
   * the rules of topup_prepare. Any change that would now hold holds (nothing signed); the plan is
   * not journaled as refused, so it stays confirmable until it expires.
   */
  async function recheckNetwork(venue, plan, network) {
    const label = plan.exchangeLabel;
    return afterApproval(plan, async () => {
      const current = await fromExchange(
        label,
        `read its ${plan.token.symbol} status on ${network.label} again`,
        () => venue.networkStatus(network),
      );
      if (!current.enabled) throw hold('DEPOSIT_DISABLED', current.reason);
      depositRules(label, network, current, plan.amount, plan.token.symbol);
      return current;
    });
  }

  /**
   * After approval: the minimum the deposit address read publishes (Gate, WhiteBIT) applies again,
   * as in topup_prepare (the higher of it and the network's; follow-ups, decision 12). A raised
   * minimum holds BELOW_DEPOSIT_MINIMUM: nothing signed, the plan stays confirmable.
   */
  async function recheckAddressMinimum(plan, network, current, deposit) {
    await afterApproval(plan, async () => {
      const minimum = higherMinimum(current.minimum, deposit.minimum);
      depositRules(plan.exchangeLabel, network, { ...current, minimum }, plan.amount, plan.token.symbol);
    });
  }

  /** `check()`, whose hold is answered as read again after approval: not signed, still confirmable. */
  async function afterApproval(plan, check) {
    try {
      return await check();
    } catch (error) {
      if (!isHold(error)) throw error;
      throw hold(
        error.code,
        `${error.message}. Read again after the card was approved: plan ${plan.planId} was not signed. ` +
          `${NOTHING_SENT} The plan stays valid until ${plan.expiresAt}; call topup_confirm again once ` +
          `${plan.exchangeLabel} accepts it, or prepare a new plan.`,
      );
    }
  }

  /** The token contract reports the decimals the network table lists (`token`: the plan's token, USDT by default). */
  async function checkDecimals(chain, network, token = tokenOf(network, 'USDT')) {
    const decimals = await chain.tokenDecimals(token);
    if (Number(decimals) !== token.decimals) {
      throw hold(
        'DECIMALS_MISMATCH',
        `${token.symbol} at ${token.contract} on ${network.label} reports ${decimals} decimals, not ${token.decimals}`,
      );
    }
  }

  /**
   * The plan's journal record when it is intact ({record, info}); otherwise {error}: PLAN_UNKNOWN
   * when there is none, PLAN_CORRUPT (possibly sent, never "nothing sent") when it is not intact.
   */
  async function loadPlan(planId) {
    if (!isPlanId(planId)) {
      return { error: { error: 'PLAN_UNKNOWN', message: 'that is not a fundkit plan id' } };
    }
    const entry = journal.read(planId);
    if (!entry) return { error: { error: 'PLAN_UNKNOWN', message: `no plan ${planId} in the journal` } };
    const info = await inspectRecord(entry);
    if (!info.trusted) return { error: damaged(info) };
    return { record: info.record, info };
  }

  /**
   * A record that passed its checks but is no longer the plan this confirm showed on the card (it
   * was replaced while the card was open), described like a damaged record: nothing of it is used.
   */
  function replacedRecord(info) {
    return {
      id: info.id,
      file: info.file,
      trusted: false,
      damage: 'changed to another plan while the card was open',
      damagedFields: [{ field: 'plan', problem: 'changed to another plan while the card was open' }],
      verified: {},
      network: null,
      recordedHash: info.record.tx?.hash ?? null,
      journalState: info.record.state,
      unverified: null,
    };
  }

  /** Explorer links of `hash` on every supported network (its chain is not verified). */
  function allExplorers(hash) {
    return Object.fromEntries(
      Object.values(NETWORKS).map((network) => [network.key, explorerLink(network, hash)]),
    );
  }

  /**
   * PLAN_CORRUPT for a journal record that is not intact (src/record.mjs, decision 13): possibly
   * sent, never signed or sent again, never "nothing sent". The answer gives the transaction hash
   * as journaled (unverified), the fields that passed their checks (`verified`) and every damaged
   * field (`damagedFields`); what the damaged bytes decode to appears only under `unverified`.
   */
  function damaged(info) {
    const planId = info.id;
    const hash = info.recordedHash;
    const { network } = info;
    const where = `${journal.plansDir}/${info.file}`;
    return {
      error: 'PLAN_CORRUPT',
      status: 'unknown',
      possiblySent: true,
      planId,
      file: where,
      damage: info.damage,
      damagedFields: info.damagedFields,
      verified: info.verified,
      ...(hash
        ? {
            txHash: hash,
            txHashSource: JOURNALED_HASH_SOURCE,
            ...(network ? { explorer: explorerLink(network, hash) } : { explorers: allExplorers(hash) }),
          }
        : {}),
      journalState: info.journalState,
      ...(info.unverified ? { unverified: info.unverified } : {}),
      unblock: HALT,
      message:
        `the journal record of plan ${planId} (${where}) is damaged (${info.damage}). fundkit cannot trust ` +
        'it, so the plan is possibly sent: its payment status is unknown, and fundkit never signs or sends this ' +
        'plan again. ' +
        (hash
          ? `The record names transaction ${hash} (as journaled; not verified); ` +
            (network
              ? `check it with the explorer link (${network.label}). `
              : 'its chain is not verified, so look it up on every explorer in `explorers`. ')
          : 'It names no readable transaction hash: check the hot wallet on the BSC and Arbitrum One explorers ' +
            "for this plan's transfer. ") +
        'Other plans are not affected. ' +
        `What to do: ${HALT}. ${CHECK_EXPLORER}`,
    };
  }

  /** The answer for a plan that already has a journaled transaction: never signed or sent again. */
  function journaled(record, already) {
    const { plan, tx } = record;
    const network = NETWORKS[plan.network.key];
    const base = {
      planId: plan.planId,
      txHash: tx.hash,
      explorer: explorerLink(network, tx.hash),
      ...(already ? { already: true } : {}),
    };
    if (record.state === 'broadcast') {
      return {
        status: 'sent',
        ...base,
        message: `${plan.amount} ${plan.token.symbol} sent to ${plan.exchangeLabel} on ${plan.network.label}. Use topup_status to follow the credit.`,
      };
    }
    // 'signed' (no outcome recorded), 'unknown', and 'rejected' (written by fundkit 0.3.0 at
    // a3572aa for an RPC error answer, which does not prove the transaction never left): unknown.
    const detail = failureDetail(record);
    return {
      status: 'unknown',
      ...base,
      message:
        `The broadcast outcome is unknown${detail}: the transaction may or may not have reached the ` +
        'network. fundkit never signs or broadcasts this plan again. Use topup_status (and the explorer ' +
        'link) to see whether it was mined.',
    };
  }

  /** What the journal recorded about a failed broadcast, as a parenthesized remark, or ''. */
  function failureDetail(record) {
    // fundkit 0.3.0 (a3572aa) wrote 'rejected' with a "Not sent" message for any RPC error answer;
    // that claim was never proven, so it is not repeated.
    if (record.state === 'rejected') return ' (the node answered the broadcast with an error)';
    return record.failure?.message ? ` (${record.failure.message})` : '';
  }

  /**
   * The plan's record as it is now, read again under the plan lock: {record} when it is still the
   * intact `prepared` record of the plan this confirm loaded (`plan`), otherwise {answer}: the
   * record as it stands (refused, journaled transaction) or, when it is damaged or was replaced,
   * PLAN_CORRUPT (decision 13). A record that changed is never overwritten.
   */
  async function stillPrepared(plan) {
    const { planId } = plan;
    const current = await loadPlan(planId);
    if (current.error) return { answer: current.error };
    if (current.record.plan.hash !== plan.hash) return { answer: damaged(replacedRecord(current.info)) };
    const changed = settled(current.record, planId);
    if (changed) {
      log(`plan ${planId} is no longer prepared (${current.record.state}); left as it is`);
      return { answer: changed };
    }
    return { record: current.record };
  }

  /** Journal a final refusal, only over the intact `prepared` record of this plan (see stillPrepared). */
  async function finalRefusal(record, code, message) {
    const current = await stillPrepared(record.plan);
    if (current.answer) return current.answer;
    // A refused plan is never signed, so it keeps no nonce reservation (repair round 12).
    journal.save({ ...withoutReservation(current.record), state: 'refused', refusal: { code, message } });
    return { error: code, hold: true, message, nothingSent: true, planId: record.plan.planId };
  }

  /** `record` without its `nonceReservation`. */
  function withoutReservation(record) {
    const copy = { ...record };
    delete copy.nonceReservation;
    return copy;
  }

  /**
   * Repair round 12: clear the nonce reservation this confirm journaled for `plan` when it ends
   * without a journaled signed transaction (the signer refused or failed, a check held, the signed
   * transaction's save failed), so that no intact record keeps a nonce another plan may reserve
   * next (decision 13). Only this plan's intact `prepared` record still holding exactly
   * `reservation` is rewritten; anything else is left as it is. Runs under the plan and wallet
   * locks. A failure is logged; the next nonce selection on this wallet and chain clears it then.
   */
  async function releaseReservation(plan, reservation) {
    try {
      const current = await loadPlan(plan.planId);
      if (current.error || current.record.plan.hash !== plan.hash) return;
      if (current.record.state !== 'prepared') return;
      if (canonicalJson(current.record.nonceReservation ?? null) !== canonicalJson(reservation)) return;
      journal.save(withoutReservation(current.record));
    } catch (error) {
      log(`plan ${plan.planId}: its unused nonce reservation could not be cleared (${errorText(error)})`);
    }
  }

  /** `signal`: the MCP request's abort signal (the client cancelled the call or it timed out). */
  async function confirm({ planId }, { signal } = {}) {
    const loaded = await loadPlan(planId);
    if (loaded.error) return loaded.error;
    // H4 (repair round 9): an intact record that already holds a journaled transaction is final
    // (never signed or sent again, never overwritten), so it is answered with its transaction
    // without the plan lock: a concurrent repeat confirm never answers "nothing sent" without the
    // hash. A prepared plan still takes the lock and is read again under it.
    if (TX_STATES.includes(loaded.record.state)) return journaled(loaded.record, true);
    const release = journal.lock(planId);
    if (!release) {
      return {
        error: 'CONFIRM_IN_PROGRESS',
        message:
          'another confirmation of this plan is running; this call sent nothing. Call topup_status later.',
        nothingSent: true,
      };
    }
    // `progress.signed`: the journaled signed transaction, once journal.save of it returned. From
    // then on no failure may be reported as "nothing sent": only a confirmed broadcast is "sent",
    // everything else is unknown with the hash.
    const progress = { signed: null };
    try {
      const answer = await confirmLocked(planId, progress, signal);
      // Decision 13: an Aster top-up's step 2, once step 1's receipt shows the USDT arrived (waiting up to 90 s), still
      // under the plan lock. A repeated confirm never sends it; topup_status does when this wait ends without it.
      if (
        loaded.record.plan.route?.kind === 'aster' &&
        !answer.already &&
        (answer.status === 'sent' || answer.status === 'unknown') &&
        answer.txHash
      ) {
        return { ...answer, step2: await asterStepTwo(planId, { waitMs: asterStepWaitMs }) };
      }
      return answer;
    } catch (error) {
      if (progress.signed) {
        const message = redact(errorText(error), credentials.values());
        log(`plan ${planId}: error after the transaction was journaled: ${message}`);
        return journaled(
          { ...progress.signed, state: 'unknown', failure: { code: 'UNEXPECTED_ERROR', message } },
          false,
        );
      }
      return refusal(error, { planId });
    } finally {
      try {
        release();
      } catch (releaseError) {
        log(`plan ${planId}: lock release failed (${errorText(releaseError)})`);
      }
    }
  }

  /** The answer for an intact record past `prepared` (a journaled transaction or a refusal), or null. */
  function settled(record, planId) {
    if (record.state === 'prepared') return null;
    if (record.state === 'refused') {
      return { ...record.refusal, error: record.refusal.code, hold: true, nothingSent: true, planId };
    }
    return journaled(record, true);
  }

  async function confirmLocked(planId, progress, signal) {
    const loaded = await loadPlan(planId);
    if (loaded.error) return loaded.error;
    let { record } = loaded;
    const { plan } = record;
    const early = settled(record, planId);
    if (early) return early;
    if (isExpired(plan, now())) {
      return finalRefusal(
        record,
        'PLAN_EXPIRED',
        `plan ${planId} expired at ${plan.expiresAt}. ${NOTHING_SENT} Prepare a new one.`,
      );
    }
    const network = NETWORKS[plan.network.key];
    const resume = { tool: 'topup_confirm', arguments: { planId } };
    const { venue, needed } = await venueFor(plan.exchange, resume);
    if (needed) return needed;
    const { signer, locked } = await signerFor(plan.exchange, resume);
    if (locked) return locked;
    if (signer.address !== plan.hotWallet) {
      return finalRefusal(
        record,
        'HOT_WALLET_CHANGED',
        `the signer's address is not the plan's hot wallet. ${NOTHING_SENT}`,
      );
    }
    // No card for a plan that could not be signed now (checked again under the wallet lock).
    const chain = makeChain(network);
    await walletNonces(plan, network, chain);

    const answer = await askApproval(server, plan, { now: now(), signal, log, clock: now });
    // The card may have been open for minutes: on every answer, read the plan's record again (this
    // confirm still holds the plan's lock). Only the intact `prepared` record of this plan goes on.
    const after = await stillPrepared(plan);
    if (after.answer) return after.answer;
    record = after.record;
    if (answer === 'no-answer') {
      // Not the owner's decision: nothing is journaled, so the plan stays confirmable until expiry.
      log(`plan ${planId}: the card got no answer`);
      return {
        error: 'CARD_NO_ANSWER',
        hold: true,
        nothingSent: true,
        planId,
        message:
          `The confirmation card got no answer (it timed out, the client could not show it, or the client ` +
          `cancelled this call before the answer). ${NOTHING_SENT} ` +
          (isExpired(plan, now())
            ? `Plan ${planId} expired at ${plan.expiresAt}; prepare a new one.`
            : `Plan ${planId} stays valid until ${plan.expiresAt}; call topup_confirm again to open a new card.`),
      };
    }
    if (answer !== 'approved') {
      return finalRefusal(
        record,
        'CARD_DECLINED',
        `The owner ${answer === 'declined' ? 'declined' : 'dismissed'} the card. ${NOTHING_SENT}`,
      );
    }
    log(`plan ${planId} approved on the card`);
    if (isExpired(plan, now())) {
      return finalRefusal(
        record,
        'PLAN_EXPIRED',
        `plan ${planId} expired at ${plan.expiresAt} before approval. ${NOTHING_SENT}`,
      );
    }
    const label = plan.exchangeLabel;
    const current = await recheckNetwork(venue, plan, network);
    const deposit = await fromExchange(label, 'read the deposit address again', () =>
      venue.depositAddress(network),
    );
    if (deposit.address !== plan.depositAddress.address) {
      return finalRefusal(
        record,
        'ADDRESS_CHANGED',
        `${label} now returns deposit address ${deposit.address}, not the planned ${plan.depositAddress.address}. ${NOTHING_SENT}`,
      );
    }
    await recheckAddressMinimum(plan, network, current, deposit);
    // Decisions 11 and 18 (d): the route read again after the card (the Circle fee; the Aster wallet's native coin).
    if (plan.route && venue.recheckRoute) {
      await afterApproval(plan, () => venue.recheckRoute(plan, { chain }));
    }
    await chain.checkChainId();
    await checkDecimals(chain, network, plan.token);
    const amountUnits = BigInt(plan.amountUnits);
    const balance = await chain.tokenBalance(plan.hotWallet, plan.token);
    if (amountUnits > balance) {
      throw hold(
        'INSUFFICIENT_BALANCE',
        `the hot wallet now holds ${formatUnits(balance, plan.token.decimals)} ${plan.token.symbol} on ${network.label}, less than ${plan.amount} ${plan.token.symbol}. ${NOTHING_SENT}`,
      );
    }
    // The wallet's nonces on this chain belong to one confirm at a time, in every process: the
    // lock is held from the nonce choice through journaling the signed transaction and the
    // broadcast attempt.
    const releaseWallet = await walletLock(network, plan.hotWallet);
    if (!releaseWallet) {
      const holder = journal.walletLockHolder(network.chainId, plan.hotWallet);
      const who = holder
        ? `the lock file ${holder.file} names process ${holder.pid}, which is running`
        : 'its lock file names no readable owner';
      throw hold(
        'WALLET_BUSY',
        `the hot wallet's lock on ${network.label} stayed held for ${Math.round(walletLockWaitMs / 1000)} s ` +
          `(${who}; normally another fundkit confirmation signing or broadcasting from this wallet), so this ` +
          `plan was not signed. ${NOTHING_SENT} Call topup_confirm again in a moment; the plan is valid until ` +
          `${plan.expiresAt}. If no other fundkit confirmation is running and the lock does not clear, see ` +
          `${STUCK_LOCK}.`,
        { unblock: STUCK_LOCK },
      );
    }
    try {
      return await signAndBroadcast({ record, plan, network, chain, signer, amountUnits, progress });
    } finally {
      try {
        releaseWallet();
      } catch (releaseError) {
        log(`plan ${planId}: wallet lock release failed (${errorText(releaseError)})`);
      }
    }
  }

  async function walletLock(network, address) {
    const deadline = Date.now() + walletLockWaitMs;
    for (;;) {
      const release = journal.walletLock(network.chainId, address);
      if (release || Date.now() >= deadline) return release;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /**
   * The other intact records at or after signing from this plan's hot wallet on this network
   * (decision 13: a damaged record contributes nothing; no wallet, chain or nonce is taken from it).
   * Holds EARLIER_TRANSFER_UNRESOLVED while one of them has a nonce the chain has not used.
   * Otherwise returns {next, others, damagedHashes}: the lowest nonce above all of theirs (or null),
   * and, for the duplicate check, the list and the transaction hashes damaged records name.
   */
  async function walletNonces(plan, network, chain, { reclaim = false } = {}) {
    const wallet = plan.hotWallet.toLowerCase();
    const others = [];
    const { intact, damagedHashes } = await otherRecords(plan);
    for (const info of intact) {
      if (info.wallet.toLowerCase() !== wallet || info.chainId !== network.chainId) continue;
      if (info.preSigning) {
        if (reclaim && info.record.nonceReservation !== undefined) reclaimReservation(info, plan, network);
        continue;
      }
      others.push({
        planId: info.id,
        txHash: info.hash,
        journalState: info.record.state,
        nonce: info.nonce,
      });
    }
    if (others.length === 0) return { next: null, others, damagedHashes };
    await chain.checkChainId();
    const confirmed = await chain.confirmedNonce(plan.hotWallet);
    const blocking = others.find((other) => other.nonce >= confirmed);
    if (blocking) throw unresolvedHold(blocking, { plan, network, confirmed });
    return { next: Math.max(...others.map((other) => other.nonce)) + 1, others, damagedHashes };
  }

  /**
   * Repair round 12 (decision 13: nonces come from the reservations of healthy records): another
   * plan's intact pre-signing record on this wallet and chain that still holds a nonce reservation
   * has no journaled signed transaction, and while this confirm holds the wallet+chain lock no
   * confirm can be signing it, so the reservation is abandoned (for example a crash between the
   * reservation and the signature). It is cleared durably, under that plan's own lock, before its
   * nonce can be reused. When that plan's lock is held (a confirm of it is running), this plan is
   * not signed: WALLET_BUSY.
   */
  function reclaimReservation(info, plan, network) {
    const release = journal.lock(info.id);
    if (!release) {
      throw hold(
        'WALLET_BUSY',
        `plan ${info.id} still holds an unused nonce reservation on this hot wallet on ${network.label} and ` +
          `another confirmation of plan ${info.id} is running, so this plan was not signed. ${NOTHING_SENT} ` +
          `Call topup_confirm again in a moment; the plan is valid until ${plan.expiresAt}. If no other ` +
          `fundkit confirmation is running and the lock does not clear, see ${STUCK_LOCK}.`,
        { unblock: STUCK_LOCK },
      );
    }
    try {
      const entry = journal.read(info.id);
      // Rewritten only when the record is still exactly the intact one inspected (unchanged since).
      if (!entry?.record || canonicalJson(entry.record) !== canonicalJson(info.record)) return;
      journal.save(withoutReservation(info.record));
      log(`plan ${info.id}: its unused nonce reservation was cleared`);
    } finally {
      release();
    }
  }

  /**
   * Every intact journal record other than this plan's, inspected, for nonce accounting (`intact`).
   * A damaged record is left out of it (decision 13): it blocks only its own plan, and no wallet,
   * chain or nonce is taken from it. Only the transaction hashes it names (as journaled, and of its
   * signed bytes; lower case) are collected (`damagedHashes`), so that a transaction identical to
   * one a damaged record may have sent is never journaled for another plan (DUPLICATE_TRANSACTION).
   */
  async function otherRecords(plan) {
    const intact = [];
    const damagedHashes = new Map();
    for (const entry of journal.list()) {
      if (entry.id === plan.planId) continue;
      const info = await inspectRecord(entry);
      if (info.trusted) {
        intact.push(info);
        continue;
      }
      for (const hash of [info.recordedHash, info.unverified?.hashOfSignedBytes]) {
        if (typeof hash === 'string') damagedHashes.set(hash.toLowerCase(), info.file);
      }
    }
    return { intact, damagedHashes };
  }

  /**
   * The warning every result of the three tools carries while plans/ holds a damaged record
   * (decision 13): each damaged record's plan id (when its file is named as a plan), file name,
   * damage, the fields that passed and the hash as journaled (unverified), or null when every
   * record is intact. For a file not named as a plan, this is the only report of what it holds.
   */
  async function journalWarning() {
    let entries;
    try {
      entries = journal.list();
    } catch (error) {
      return {
        damagedRecords: [],
        unblock: HALT,
        message:
          `the journal directory ${journal.plansDir} could not be listed (${errorText(error)}), so damaged ` +
          'records cannot be ruled out.',
      };
    }
    const damagedRecords = [];
    for (const entry of entries) {
      const info = await inspectRecord(entry);
      if (info.trusted) continue;
      damagedRecords.push({
        ...(isPlanId(info.id) ? { planId: info.id } : {}),
        file: info.file,
        damage: info.damage,
        damagedFields: info.damagedFields,
        verified: info.verified,
        ...(info.recordedHash ? { recordedTxHash: info.recordedHash } : {}),
        journalState: info.journalState,
      });
    }
    if (damagedRecords.length === 0) return null;
    const list = damagedRecords
      .map((record) => (record.planId ? `plan ${record.planId} (${record.file})` : record.file))
      .join(', ');
    return {
      damagedRecords,
      unblock: HALT,
      message:
        `the journal in ${journal.plansDir} holds ${damagedRecords.length === 1 ? 'a damaged record' : `${damagedRecords.length} damaged records`}: ` +
        `${list}. Each blocks only its own plan: fundkit never signs or sends it again and reports it as ` +
        'possibly sent (see topup_status). Other plans are not affected. This warning stays until the owner ' +
        `resolves each record: ${HALT}. ${CHECK_EXPLORER}`,
    };
  }

  /** `tool` with the journal warning (decision 13) added to every result. */
  function warned(tool) {
    return async (...args) => {
      const answer = await tool(...args);
      const warning = await journalWarning();
      return warning ? { ...answer, journalWarning: warning } : answer;
    };
  }

  /** EARLIER_TRANSFER_UNRESOLVED for this plan, naming the blocking (intact) record and what to do. */
  function unresolvedHold(blocking, { plan, network, confirmed }) {
    const explorer = explorerLink(network, blocking.txHash);
    const retry = `call topup_confirm for this plan again before it expires at ${plan.expiresAt}`;
    const message =
      `plan ${blocking.planId} has a journaled transaction ${blocking.txHash} (nonce ${blocking.nonce}, ` +
      `journaled as ${JSON.stringify(blocking.journalState)}) from this hot wallet on ${network.label} that ` +
      `the chain has not used yet (the wallet's confirmed nonce is ${confirmed}). fundkit signs nothing more ` +
      `from this wallet on this chain until that nonce is used on chain, so this plan was not signed. ` +
      `${NOTHING_SENT} Check plan ${blocking.planId} with topup_status and its explorer link; once that ` +
      `transaction is mined (or another transaction from the wallet uses nonce ${blocking.nonce}), ${retry}. ` +
      `If it stays unmined (for example the node refused it for the network fee): ${UNBLOCK}.`;
    return hold('EARLIER_TRANSFER_UNRESOLVED', message, {
      blockingPlan: { ...blocking, explorer },
      unblock: UNBLOCK,
    });
  }

  async function signAndBroadcast(context) {
    const { plan, network, chain, amountUnits, progress } = context;
    const { planId } = plan;
    const { next, others, damagedHashes } = await walletNonces(plan, network, chain, { reclaim: true });
    const pending = await chain.nonce(plan.hotWallet);
    const nonce = next === null ? pending : Math.max(pending, next);
    const fee =
      plan.route?.kind === 'cctp'
        ? await cctpNetworkFee(chain)
        : await networkFee(chain, network, {
            hotWallet: plan.hotWallet,
            to: plan.depositAddress.address,
            amountUnits,
            token: plan.token,
          });
    // This plan's own record, after the last RPC wait: still its intact `prepared` record.
    const ready = await stillPrepared(plan);
    if (ready.answer) {
      log(`plan ${planId}: the record changed before signing; nothing was signed`);
      return ready.answer;
    }
    // F3: the nonce chosen for this plan is journaled first, as a field of its own bound to the plan
    // (still `prepared`: nothing is signed yet). The signed transaction must carry exactly this
    // nonce, here and on every later inspection of the record (src/record.mjs).
    const reservation = { planId, planHash: plan.hash, chainId: network.chainId, nonce };
    try {
      journal.save({ ...ready.record, nonceReservation: reservation });
      return await signReserved({ ...context, reservation, others, damagedHashes, fee });
    } finally {
      // Repair round 12: no signed transaction journaled (the signer refused or failed, a check
      // held, the save failed): the reservation is cleared, under the plan and wallet locks.
      if (!progress.signed) await releaseReservation(plan, reservation);
    }
  }

  /** signAndBroadcast once this plan's nonce reservation is durable. */
  async function signReserved(context) {
    const { record, plan, network, chain, signer, amountUnits, progress } = context;
    const { reservation, others, damagedHashes, fee } = context;
    const { planId } = plan;
    const { nonce } = reservation;
    // G2/G3 (repair round 8), in this order once the reservation is durable: this plan's own record
    // read again (H1: damaged now, it is possibly sent and never signed, decision 13), then expiry,
    // then (spec v3, D-G3) the native balance read again against the fee this transaction is signed
    // with, then expiry once more, then the signer call, with nothing awaited between that last
    // expiry check and the call. A shortfall signs nothing; the reservation is cleared (finally of
    // signAndBroadcast), and the plan stays confirmable until it expires.
    const reserved = await stillPrepared(plan);
    if (reserved.answer) {
      log(`plan ${planId}: the record changed after the nonce reservation; nothing was signed`);
      return reserved.answer;
    }
    if (isExpired(plan, now())) return expiredBeforeSigning(record, plan, 'before it was signed');
    const native = await chain.nativeBalance(plan.hotWallet);
    if (native < fee.maxFee) {
      log(`plan ${planId}: too little ${network.nativeSymbol} for the network fee; nothing was signed`);
      throw insufficientGas(
        network,
        plan.hotWallet,
        native,
        fee.maxFee,
        `Plan ${planId} stays valid until ${plan.expiresAt}: top up the hot wallet with ` +
          `${network.nativeSymbol} and call topup_confirm again, or prepare a new plan.`,
      );
    }
    if (isExpired(plan, now())) return expiredBeforeSigning(record, plan, 'before it was signed');
    const signed =
      plan.route?.kind === 'cctp'
        ? await signer.signCctpDeposit({
            amountUnits,
            maxFeeUnits: BigInt(plan.route.maxFeeUnits),
            nonce,
            gas: fee.gasLimit,
            ...fee.fees,
          })
        : await signer.signTransfer({
            chainId: network.chainId,
            token: planTokenContract(plan, network),
            to: plan.depositAddress.address,
            amountUnits,
            nonce,
            gas: fee.gasLimit,
            ...fee.fees,
          });
    await checkSigned(signed, plan, network, nonce);
    // And once more before the signed transaction is journaled: if the plan expired while it was
    // being signed, the signature is dropped (never journaled, never broadcast).
    if (isExpired(plan, now())) {
      return expiredBeforeSigning(
        record,
        plan,
        'while it was being signed; the signed transaction was discarded, never journaled or broadcast',
      );
    }
    const twin = others.find((other) => other.txHash === signed.hash);
    if (twin) {
      throw hold(
        'DUPLICATE_TRANSACTION',
        `the signed transaction is already journaled for plan ${twin.planId}, so it is not journaled or sent ` +
          `for this plan. ${NOTHING_SENT}`,
      );
    }
    const damagedTwin = damagedHashes.get(signed.hash.toLowerCase());
    if (damagedTwin) {
      throw hold(
        'DUPLICATE_TRANSACTION',
        `the signed transaction ${signed.hash} is the one the damaged journal record ${damagedTwin} names, so it ` +
          'is not journaled or sent for this plan. This confirm sent nothing: its signature was discarded, never ' +
          `journaled or broadcast. The identical transaction named by the damaged journal record ${damagedTwin} ` +
          "may already have been sent. A transfer of another amount, or after the wallet's next transaction, " +
          'signs differently.',
      );
    }

    // The record must still be this plan's intact `prepared` record holding this confirm's
    // reservation: anything else is never overwritten, and the signature is discarded (never
    // journaled, never broadcast).
    const current = await stillPrepared(plan);
    if (current.answer) {
      log(`plan ${planId}: the record changed before journaling; the signature was discarded`);
      return current.answer;
    }
    if (canonicalJson(current.record.nonceReservation ?? null) !== canonicalJson(reservation)) {
      log(`plan ${planId}: the nonce reservation changed before journaling; the signature was discarded`);
      throw hold(
        'PLAN_CHANGED',
        `the journal record of plan ${planId} no longer holds the nonce this confirm reserved, so the signed ` +
          `transaction was discarded (never journaled or broadcast). ${NOTHING_SENT} Call topup_confirm again ` +
          `before the plan expires at ${plan.expiresAt}.`,
      );
    }
    // Journal first (fsync, read back), broadcast second: from here on this plan is never signed
    // again. A save that fails, or a record that does not read back as this exact intact signed
    // record, means the broadcast is never attempted (F1).
    const sent = {
      ...current.record,
      state: 'signed',
      tx: { raw: signed.raw, hash: signed.hash, signedAt: new Date().toISOString() },
    };
    let written;
    try {
      written = journal.save(sent);
    } catch (saveError) {
      return notBroadcast(plan, signed, saveError);
    }
    progress.signed = sent;
    const journaledProblem = await signedRecordProblem(planId, written, signed, reservation);
    if (journaledProblem) {
      return notBroadcast(plan, signed, hold('JOURNAL_VERIFY_FAILED', journaledProblem));
    }
    log(`plan ${planId} signed: ${signed.hash}`);
    let outcome;
    try {
      const acknowledged = await chain.broadcast(signed.raw);
      // Accepted only when the node answers with this transaction's own hash (computed here from
      // the signed bytes); any other answer (null, none, another hash, not a string) is unknown.
      if (typeof acknowledged === 'string' && acknowledged.toLowerCase() === signed.hash.toLowerCase()) {
        outcome = { state: 'broadcast', broadcastAt: new Date().toISOString() };
      } else {
        const said = acknowledged === undefined ? 'no result' : JSON.stringify(acknowledged);
        outcome = {
          state: 'unknown',
          failure: {
            code: 'BROADCAST_UNACKNOWLEDGED',
            message: `the node acknowledged the broadcast with ${said} instead of the transaction hash ${signed.hash}`,
          },
        };
      }
    } catch (broadcastError) {
      // Any error answer or failure of eth_sendRawTransaction: the node may still have taken the
      // transaction (or relayed it), so the outcome is unknown, never "not sent".
      outcome = {
        state: 'unknown',
        failure: { code: 'BROADCAST_UNKNOWN', message: broadcastErrorText(broadcastError, network, plan) },
      };
    }
    const final = { ...sent, ...outcome };
    // F2: the outcome is journaled only over the exact signed record this confirm wrote (read again
    // under the plan and wallet locks). A record that changed or was damaged during the broadcast is
    // left exactly as it is (decision 13: the plan is then possibly sent), and the outcome is answered here.
    const before = journal.read(planId);
    if (before?.text !== written) {
      return changedDuringBroadcast(final, before);
    }
    try {
      journal.save(final);
    } catch (saveError) {
      const message = redact(errorText(saveError), credentials.values());
      log(`plan ${planId}: the broadcast outcome could not be journaled (${message})`);
      return journaled(
        {
          ...final,
          state: 'unknown',
          failure: {
            code: 'JOURNAL_WRITE_FAILED',
            message:
              `${final.state === 'broadcast' ? 'the node accepted it' : final.failure.message}, but ` +
              `fundkit could not record that in its journal: ${message}`,
          },
        },
        false,
      );
    }
    log(
      `plan ${planId} ${final.state === 'broadcast' ? 'broadcast' : 'broadcast outcome unknown'}: ${signed.hash}`,
    );
    return journaled(final, false);
  }

  /**
   * Why the plan's journal record is not exactly the intact signed record this confirm wrote
   * (`written`), or null: it must read back as that text and pass every check, in state `signed`,
   * with this transaction's hash and the reserved nonce.
   */
  async function signedRecordProblem(planId, written, signed, reservation) {
    const entry = journal.read(planId);
    if (!entry) return 'the signed record is missing after it was saved';
    if (entry.text !== written) return 'the signed record does not read back as it was written';
    const info = await inspectRecord(entry);
    if (!info.trusted) return `the signed record fails its checks after it was saved (${info.damage})`;
    if (
      info.record.state !== 'signed' ||
      !sameHash(info.hash, signed.hash) ||
      info.nonce !== reservation.nonce
    ) {
      return 'the saved record is not this signed transaction';
    }
    return null;
  }

  /**
   * The answer when the signed transaction's journal save failed or did not verify (F1): it was
   * never broadcast. "Nothing was sent" only while the plan's record is still its intact
   * `prepared` one (the save never replaced it); otherwise the record as it now stands is named
   * (a damaged one blocks this plan, decision 13).
   */
  async function notBroadcast(plan, signed, error) {
    const { planId } = plan;
    const why = redact(errorText(error), credentials.values());
    log(`plan ${planId}: the signed transaction was not journaled intact (${why}); not broadcast`);
    const entry = journal.read(planId);
    const info = entry ? await inspectRecord(entry) : null;
    const code = typeof error?.code === 'string' ? error.code : 'JOURNAL_WRITE_FAILED';
    if (info?.trusted && info.preSigning) {
      return {
        error: code,
        hold: true,
        nothingSent: true,
        broadcastAttempted: false,
        planId,
        message:
          `the signed transaction could not be journaled (${why}), so fundkit discarded it and never broadcast ` +
          `it. ${NOTHING_SENT} The plan stays valid until ${plan.expiresAt}; call topup_confirm again once the ` +
          'state directory is writable.',
      };
    }
    return {
      error: code,
      hold: true,
      broadcastAttempted: false,
      planId,
      txHash: signed.hash,
      ...(info && !info.trusted
        ? { damage: info.damage, damagedFields: info.damagedFields, unblock: HALT }
        : {}),
      message:
        `the signed transaction ${signed.hash} was not journaled intact (${why}), so fundkit never broadcast it. ` +
        (info && !info.trusted
          ? `The journal record of plan ${planId} is now damaged (${info.damage}); it is left as it is, and ` +
            `fundkit never signs or broadcasts this plan again. What to do: ${HALT}.`
          : `The journal record of plan ${planId} now ${entry ? `holds state ${JSON.stringify(info.record.state)}` : 'is missing'}; ` +
            'fundkit never signs or broadcasts this plan again.'),
    };
  }

  /**
   * The answer when the plan's signed record changed or was damaged while the broadcast was in
   * flight (F2): the outcome with the hash, and the record left as it is.
   */
  async function changedDuringBroadcast(final, before) {
    const { plan } = final;
    const answer = journaled(final, false);
    const info = before ? await inspectRecord(before) : null;
    let state = 'is missing';
    if (before) state = info.trusted ? 'was replaced by another record' : `is damaged (${info.damage})`;
    log(`plan ${plan.planId}: the journal record ${state} after the broadcast; left as it is`);
    return {
      ...answer,
      journalDamaged: true,
      ...(info && !info.trusted ? { damage: info.damage, damagedFields: info.damagedFields } : {}),
      unblock: HALT,
      message:
        `${answer.message} The journal record of plan ${plan.planId} ${state} while the transaction was being ` +
        `broadcast, so fundkit did not record this outcome over it and left it as it is. ` +
        'fundkit never signs or broadcasts this plan again. ' +
        `Keep this transaction hash. What to do: ${HALT}.`,
    };
  }

  function expiredBeforeSigning(record, plan, when) {
    log(`plan ${plan.planId} expired ${when.split(';')[0]}; not sent`);
    return finalRefusal(
      record,
      'PLAN_EXPIRED',
      `plan ${plan.planId} expired at ${plan.expiresAt} ${when}. ${NOTHING_SENT} Prepare a new one.`,
    );
  }

  /** The node's own words for a failed broadcast, and for an insufficient fee the plain meaning too. */
  function broadcastErrorText(error, network, plan) {
    const words = `the node answered: ${nodeText(error)}`;
    if (isInsufficientFunds(error)) {
      return (
        `${words}; in plain words, the hot wallet ${plan.hotWallet} has too little ${network.nativeSymbol} on ` +
        `${network.label} for the network fee`
      );
    }
    return words;
  }

  /** A plain-words hold for a fee or broadcast failure. */
  function gasHold(code, what, error, network, plan) {
    if (isInsufficientFunds(error)) {
      return hold(
        code,
        `Not sent: the hot wallet ${plan.hotWallet} has too little ${network.nativeSymbol} on ${network.label} ` +
          `to pay the network fee. Top it up with ${network.nativeSymbol} and prepare a new plan.`,
      );
    }
    return hold(code, `Not sent: ${what} (${errorText(error)}).`);
  }

  /**
   * Defense in depth: the signed transaction is exactly the plan's transfer with the reserved
   * nonce, and its hash is its own.
   */
  async function checkSigned(signed, plan, network, nonce) {
    const { raw } = signed;
    if (typeof signed.hash !== 'string' || signed.hash.toLowerCase() !== keccak256(raw).toLowerCase()) {
      throw hold(
        'SIGNED_TX_MISMATCH',
        `the signer's transaction hash is not the hash of its signed transaction. ${NOTHING_SENT}`,
      );
    }
    const tx = parseTransaction(raw);
    if (plan.route?.kind === 'cctp') {
      // Decision 18: every field of the deposit the signer built, checked against the plan before it is journaled.
      const { problems } = await depositProblems(raw, {
        hotWallet: plan.hotWallet,
        recipient: plan.route.recipient,
        amountUnits: plan.amountUnits,
        maxFeeUnits: plan.route.maxFeeUnits,
      });
      if (problems.length > 0 || tx.nonce !== nonce) {
        throw hold(
          'SIGNED_TX_MISMATCH',
          `the signed deposit does not match the plan (${problems.join('; ') || 'nonce'}). ${NOTHING_SENT}`,
        );
      }
      return;
    }
    const call = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    const ok =
      tx.chainId === network.chainId &&
      tx.nonce === nonce &&
      tx.to?.toLowerCase() === planTokenContract(plan, network).toLowerCase() &&
      (tx.value ?? 0n) === 0n &&
      call.functionName === 'transfer' &&
      call.args[0].toLowerCase() === plan.depositAddress.address.toLowerCase() &&
      call.args[1] === BigInt(plan.amountUnits);
    if (!ok) {
      throw hold('SIGNED_TX_MISMATCH', `the signed transaction does not match the plan. ${NOTHING_SENT}`);
    }
  }

  async function status({ planId }) {
    const { record, error } = await loadPlan(planId);
    if (error) return error;
    const { plan } = record;
    if (plan.route?.kind === 'cctp' && TX_STATES.includes(record.state)) return cctpStatus(record);
    if (plan.route?.kind === 'aster' && TX_STATES.includes(record.state)) return asterStatus(record);
    if (record.state === 'prepared' || record.state === 'refused') {
      // An intact record before any signing attempt: the only kind that is ever "nothing sent".
      return {
        error: 'PLAN_NOT_SENT',
        message:
          record.state === 'refused'
            ? `plan ${planId} was refused (${record.refusal.code}): ${record.refusal.message}`
            : `plan ${planId} has not been confirmed; nothing was sent. ` +
              (isExpired(plan, now())
                ? `It expired at ${plan.expiresAt}.`
                : `It can be confirmed until ${plan.expiresAt}.`),
        nothingSent: true,
        planId,
        state: record.state,
      };
    }
    const network = NETWORKS[plan.network.key];
    const base = {
      planId,
      txHash: record.tx.hash,
      explorer: explorerLink(network, record.tx.hash),
      broadcast: record.state,
      ...(failureDetail(record) ? { broadcastNote: failureDetail(record).slice(2, -1) } : {}),
    };
    // One transaction moves USDT once: if an earlier-signed plan journals the same transaction
    // (fundkit 0.3.0 up to commit 7fdef90 could write that), its status is reported for that plan only.
    const twin = await earlierTwin(planId, record);
    if (twin) {
      return {
        status: 'unknown',
        ...base,
        sharedWith: twin,
        message:
          `the same transaction ${record.tx.hash} is also journaled for plan ${twin}, which signed it first. ` +
          `One transaction moves USDT once, so its on-chain and exchange status is reported for plan ${twin} ` +
          'only; use topup_status with that plan id and the explorer link. This plan has no transfer of its own.',
      };
    }
    // Every journaled transaction (sent, unknown, signed, or a legacy 'rejected') is looked up on
    // chain by its hash and at the exchange. Each source is read on its own: a failure of one is
    // named in `unavailable` and never hides what the other gave. Only a receipt that shows a
    // revert is `failed`. A missing receipt proves nothing (a load-balanced or pruned node may lack
    // it even for a mined transaction), so the exchange decides whenever it lists the hash, and
    // without its record the answer is `pending` or `unknown`.
    const unavailable = [];
    const unreadable = (part, readError) => {
      const message = redact(errorText(readError), credentials.values());
      log(`status of ${planId}: the ${part} read failed: ${message}`);
      unavailable.push({
        part,
        error: typeof readError?.code === 'string' ? readError.code : 'READ_FAILED',
        message,
      });
    };
    const chain = makeChain(network);
    let onChain = null;
    try {
      const receipt = await chain.receipt(record.tx.hash);
      // viem maps the receipt's status 0x1 to 'success' and 0x0 to 'reverted'; a missing status is
      // null and any other value undefined. Only an explicit revert proves the transfer failed.
      const blockNumber = receipt?.blockNumber?.toString() ?? null;
      if (receipt && receipt.status === 'reverted') {
        // A revert is decided only together with the exchange's record (below).
        onChain = { mined: true, receiptVisible: true, success: false, reverted: true, blockNumber };
      } else if (receipt) {
        onChain = {
          mined: true,
          receiptVisible: true,
          success: receipt.status === 'success' ? true : null,
          blockNumber,
        };
      } else {
        // No receipt from this node. The transaction lookup tells whether this node has it in a
        // block (mined, receipt withheld: the outcome is unknown, never "not mined"), in its pool,
        // or not at all. `mined: false` means only that this node shows it in no block; until the
        // lookup answers (and when it fails) the mining state is unknown: `mined: null` (H5).
        onChain = {
          mined: null,
          receiptVisible: false,
          seenByNode: null,
          nonce: parseTransaction(record.tx.raw).nonce,
        };
        const transaction = await chain.transaction(record.tx.hash);
        onChain.seenByNode = Boolean(transaction);
        onChain.mined = false;
        const minedIn = transaction?.blockNumber;
        if (minedIn !== null && minedIn !== undefined) {
          onChain = {
            mined: true,
            receiptVisible: false,
            seenByNode: true,
            success: null,
            outcomeUnknown: true,
            blockNumber: minedIn.toString(),
            nonce: onChain.nonce,
          };
        }
      }
    } catch (chainError) {
      unreadable('rpc', chainError);
    }
    let deposit = null;
    let exchangeRead = false;
    // Records the exchange listed without a transaction hash (follow-ups, decision 7).
    let withoutHash = 0;
    try {
      const { venue, needed } = await venueFor(plan.exchange, {
        tool: 'topup_status',
        arguments: { planId },
      });
      if (needed) return awaitingCredit(needed, { record, base, onChain, unavailable });
      deposit = await fromExchange(plan.exchangeLabel, 'read its deposit records', () =>
        // G4: every permitted window from the plan's creation (minus the margin) through now.
        venue.findDeposit(network, record.tx.hash, {
          since: Date.parse(plan.createdAt) - LOOKUP_MARGIN_MS,
          until: now(),
        }),
      );
      exchangeRead = true;
      if (deposit?.notListed) {
        withoutHash = deposit.withoutHash;
        deposit = null;
      }
    } catch (exchangeError) {
      unreadable('exchange', exchangeError);
    }
    const label = plan.exchangeLabel;
    const partial = () => (unavailable.length > 0 ? { unavailable } : {});
    // Shown whenever the exchange was read and lists no record with this hash.
    const hashless =
      withoutHash > 0
        ? {
            exchangeNote: `${label} listed ${withoutHash} deposit record(s) without a transaction hash; check them in its history`,
          }
        : {};
    if (onChain?.reverted) {
      return revertedAnswer({ base, onChain, deposit, exchangeRead, partial, label, hashless });
    }
    if (deposit) {
      // The exchange lists this hash, so the transaction is on chain whatever this node shows.
      const answer = {
        ...depositAnswer(deposit, onChain, label),
        ...base,
        onChain,
        ...partial(),
        ...(onChain?.receiptVisible
          ? {}
          : {
              note: `${onChain ? 'this RPC node shows no receipt for the transaction' : 'the RPC node could not be read'}, but ${label} lists it`,
            }),
      };
      // Decision 7: only the final credit (never a provisional one, which is `pending`) starts the plan's
      // one automatic transfer; later calls report that transfer.
      if (answer.status === 'credited' && plan.thenToTrading && afterCredit) {
        return { ...answer, then: await afterCredit(plan, deposit) };
      }
      return answer;
    }
    if (!exchangeRead) {
      // The exchange could not be read: what the chain shows, and that the credit is not verified.
      return {
        status:
          onChain && !onChain.receiptVisible && onChain.seenByNode && !onChain.mined ? 'pending' : 'unknown',
        ...base,
        onChain,
        ...partial(),
        message:
          `${chainWords(onChain)}. The ${label} deposit record could not be read now, so the credit is not ` +
          'verified; call topup_status again later. fundkit never sends this transaction again.',
      };
    }
    if (!onChain) {
      return {
        status: 'unknown',
        ...base,
        ...hashless,
        onChain,
        ...partial(),
        message:
          `the RPC node could not be read now, and ${label} lists no deposit with this hash yet. Check the ` +
          'explorer link or call topup_status again later; fundkit never sends this transaction again.',
      };
    }
    if (onChain.receiptVisible) {
      if (onChain.success) {
        return {
          status: 'pending',
          ...base,
          ...hashless,
          onChain,
          exchange: `${label} lists no deposit with this transaction hash yet`,
        };
      }
      return {
        status: 'unknown',
        ...base,
        ...hashless,
        onChain,
        message:
          `this RPC node returned a receipt for the transaction (block ${onChain.blockNumber ?? 'not given'}) ` +
          'without a recognisable status, so fundkit cannot tell from it whether the transfer succeeded; ' +
          `${label} lists no deposit with this hash yet. Check the explorer link; fundkit never sends it again.`,
      };
    }
    if (onChain.mined) {
      // In a block on this node, but its receipt is not available here: the outcome is unknown.
      return {
        status: 'unknown',
        ...base,
        ...hashless,
        onChain,
        ...partial(),
        message:
          `${chainWords(onChain).replace(/^On chain: /, 'this RPC node shows the transaction ')}; ` +
          `${label} lists no deposit with this hash yet. Check the explorer link or call topup_status again ` +
          'later; fundkit never sends this transaction again.',
      };
    }
    if (onChain.seenByNode) {
      return {
        status: 'pending',
        ...base,
        ...hashless,
        onChain,
        exchange: 'the transaction is not mined yet, so the exchange cannot list it',
      };
    }
    const txNonce = onChain.nonce;
    let usedNonces = null;
    try {
      usedNonces = await chain.confirmedNonce(plan.hotWallet);
    } catch (nonceError) {
      unreadable('rpc', nonceError);
    }
    let message;
    if (onChain.seenByNode === null) {
      // The transaction lookup failed (under `unavailable`): whether this node has it, in a block
      // or in its pool, is not known.
      message =
        'this RPC node shows no receipt for this hash, and the transaction could not be looked up now, so ' +
        `whether it was mined is unknown${usedNonces === null ? '' : ` (the hot wallet's confirmed nonce is ${usedNonces}; this transaction's is ${txNonce})`}; ` +
        `${label} lists no deposit with this hash. Check the explorer link or call topup_status again later; ` +
        'fundkit never sends it again.';
    } else if (usedNonces === null) {
      message =
        "this RPC node shows no receipt and no transaction for this hash, and the wallet's nonce could not " +
        `be read now; ${label} lists no deposit with this hash. Check the explorer link; fundkit never ` +
        'sends it again.';
    } else if (usedNonces > txNonce) {
      message =
        `this RPC node shows no receipt and no transaction for this hash, and the hot wallet's nonce ` +
        `${txNonce} has moved on (confirmed nonce ${usedNonces}); ${label} lists no deposit ` +
        'with this hash. Some RPC nodes lack receipts of mined transactions, so fundkit cannot tell ' +
        'whether it was mined or replaced: check the explorer link. fundkit never sends it again.';
    } else {
      message =
        `this RPC node shows no receipt and no transaction for this hash, and nonce ${txNonce} is still ` +
        'unused: it may not have reached the network, or not yet this node. Check the explorer link; ' +
        `fundkit never sends it again. If it never arrives: ${UNBLOCK}.`;
    }
    return {
      status: 'unknown',
      ...base,
      ...hashless,
      onChain: { ...onChain, ...(usedNonces === null ? {} : { confirmedNonce: usedNonces }) },
      ...partial(),
      message,
    };
  }

  /**
   * topup_status when this RPC node's receipt for this hash says the transaction reverted. `failed`
   * only when the exchange's history search completed and lists no deposit with the hash; a
   * deposit record there contradicts the receipt (unknown, both shown); an exchange that was not
   * read, or whose search did not complete, leaves it unknown. Never claims what the transfer moved: one
   * node's receipt is reported as what it says, for the owner to verify on the explorer. While the
   * exchange lists records without a transaction hash (`hashless`), one of them may be this
   * transfer: unknown, never failed (follow-ups, decision 7).
   */
  function revertedAnswer({ base, onChain, deposit, exchangeRead, partial, label, hashless }) {
    const receiptWords = `this RPC node's receipt for this hash reports the transaction reverted (block ${onChain.blockNumber ?? 'not given'})`;
    if (deposit) {
      return {
        status: 'unknown',
        ...base,
        onChain,
        exchangeRecord: depositRecord(deposit),
        ...partial(),
        message:
          `${receiptWords}, but ${label} lists a deposit with this hash as ${deposit.status} ` +
          `("${deposit.exchangeStatus.text}"). The two contradict each other: check the explorer link and the ` +
          `${label} deposit history. fundkit never sends this transaction again.`,
      };
    }
    if (!exchangeRead) {
      return {
        status: 'unknown',
        ...base,
        onChain,
        ...partial(),
        message:
          `${receiptWords}, and the ${label} deposit history could not be read completely now; verify on the ` +
          'explorer link, and call topup_status again later. fundkit never sends this transaction again.',
      };
    }
    if (hashless.exchangeNote) {
      return {
        status: 'unknown',
        ...base,
        ...hashless,
        onChain,
        ...partial(),
        message:
          `${receiptWords}, and ${label} lists no deposit with this hash, but it lists deposit records without ` +
          'a transaction hash, so fundkit cannot rule this transfer out among them. Check the explorer link and ' +
          `the ${label} deposit history. fundkit never sends this transaction again.`,
      };
    }
    return {
      status: 'failed',
      ...base,
      onChain,
      exchange: `${label} lists no deposit with this transaction hash`,
      ...partial(),
      reason: REVERTED,
    };
  }

  /** What the chain showed for a journaled transaction, in words (`onChain` null: not readable). */
  function chainWords(onChain) {
    if (!onChain) return 'On chain: the RPC node could not be read now';
    if (onChain.reverted) {
      // One node's receipt alone is not proof that the transfer failed (docs/reference.md, section "Exactly once");
      // what it means is decided only together with the exchange's record.
      return (
        `On chain: this RPC node's receipt says the transaction reverted (block ${onChain.blockNumber ?? 'not given'}); ` +
        "one node's receipt alone does not prove the outcome"
      );
    }
    if (onChain.mined && !onChain.receiptVisible) {
      return `On chain: mined in block ${onChain.blockNumber}, receipt not available from this node, execution outcome unknown`;
    }
    if (onChain.receiptVisible && onChain.success) {
      return `On chain: mined in block ${onChain.blockNumber}, receipt status success (the USDT left the hot wallet)`;
    }
    if (onChain.receiptVisible) {
      return `On chain: this RPC node returned a receipt (block ${onChain.blockNumber ?? 'not given'}) without a recognisable status`;
    }
    if (onChain.seenByNode) return "On chain: in the node's pool, not mined yet";
    if (onChain.seenByNode === null) {
      return 'On chain: this RPC node shows no receipt, and whether it knows the transaction could not be read';
    }
    return 'On chain: this RPC node shows no receipt and no transaction for this hash yet';
  }

  /**
   * The id of another plan whose intact journal record holds the same transaction and signed it
   * earlier, or null. A damaged record is never used for this (decision 13).
   */
  async function earlierTwin(planId, record) {
    const key = (entry) => [String(entry.record.tx.signedAt ?? ''), entry.id];
    const mine = key({ id: planId, record });
    for (const entry of journal.list()) {
      if (entry.id === planId || !entry.record?.tx || !sameHash(entry.record.tx.hash, record.tx.hash)) {
        continue;
      }
      const info = await inspectRecord(entry);
      if (!info.trusted || info.preSigning) continue;
      const theirs = key(entry);
      if (theirs[0] < mine[0] || (theirs[0] === mine[0] && theirs[1] < mine[1])) return entry.id;
    }
    return null;
  }

  /**
   * topup_status of a journaled transaction when the exchange has no credentials in this session:
   * what the chain shows, with the hash and explorer link, and the credential request for the one
   * part still unverified, the exchange credit. Never "nothing sent": the transaction is journaled.
   */
  function awaitingCredit(needed, { record, base, onChain, unavailable }) {
    const label = record.plan.exchangeLabel;
    const seen = chainWords(onChain).replace(/^On chain: /, '');
    return {
      ...needed,
      ...base,
      onChain,
      ...(unavailable.length > 0 ? { unavailable } : {}),
      message:
        `The transfer's transaction ${record.tx.hash} is journaled (${record.state}); on chain: ${seen}. ` +
        `The ${label} deposit record was not read, so the credit is not verified yet: ${needed.message}.`,
      awaiting: `the ${label} deposit record for this hash (the exchange credit); reading it needs ${label} API credentials in this session`,
      next:
        'Tell the owner the transaction hash, the explorer link and what the chain shows, and that the exchange ' +
        'credit is not verified yet. Then show choiceStep (one question, two options, Doppler Service Token ' +
        'first); only the option the operator selects runs. Once connected, call resume.tool with ' +
        'resume.arguments to finish this status check. fundkit never sends this transaction again.',
    };
  }

  /** The exchange's deposit record: status, amount (or why it is unavailable) and own status text. */
  function depositRecord(deposit) {
    return {
      status: deposit.status,
      amount: deposit.amount,
      ...(deposit.amountUnavailable ? { amountUnavailable: deposit.amountUnavailable } : {}),
      exchangeStatus: deposit.exchangeStatus,
    };
  }

  /**
   * The exchange's deposit record as a status answer. An exchange-side failure (the exchange
   * rejected or rolled back the deposit) is `held` with the exchange's own text and a plain note:
   * `failed` is kept for a receipt that explicitly reverted (revertedAnswer). A provisional credit
   * is `pending` with a note (follow-ups, decision 1); a held deposit says that the exchange holds
   * it and not to send again (decision 2).
   */
  function depositAnswer(deposit, onChain, label) {
    const amount = deposit.amountUnavailable ? { amountUnavailable: deposit.amountUnavailable } : {};
    const amounts =
      deposit.status === 'credited'
        ? { amount: deposit.amount, ...amount }
        : { depositAmount: deposit.amount, ...amount };
    if (deposit.status !== 'failed') {
      let note = {};
      if (deposit.status === 'pending' && deposit.provisional) {
        note = { exchangeNote: `credited provisionally by ${label}; waiting for its final confirmation` };
      } else if (deposit.status === 'credited' && deposit.locked) {
        // Binance status 6: credited, not unlocked yet (topup-auto-transfer spec, decision 4).
        note = {
          depositLocked: true,
          message:
            `${label} has credited the deposit, but ${label} has not unlocked this deposit yet ` +
            `(${deposit.exchangeStatus.text}): the USDT is on the exchange and cannot be moved or withdrawn ` +
            'until it is unlocked. Call topup_status again later.',
        };
      } else if (deposit.status === 'held') {
        note = {
          exchangeNote:
            `held by ${label} (${deposit.exchangeStatus.text}); this usually clears by itself; ` +
            'do not send again',
        };
      }
      return { status: deposit.status, ...amounts, exchangeStatus: deposit.exchangeStatus, ...note };
    }
    const said = `${label} reports this deposit as "${deposit.exchangeStatus.text}": ${label} rejected or rolled back the credit`;
    return {
      status: 'held',
      ...amounts,
      exchangeStatus: deposit.exchangeStatus,
      exchangeRejected: true,
      exchangeNote:
        onChain?.receiptVisible && onChain.success
          ? `The transfer's receipt shows success, so the USDT left the hot wallet on-chain, but ${said}. ` +
            `The USDT is not credited to the account; contact ${label} support with the transaction hash.`
          : `${said}. This RPC node shows no successful receipt for the transaction, so check the explorer link ` +
            `to see whether the USDT left the hot wallet; if it did, contact ${label} support with the transaction hash.`,
    };
  }

  /**
   * The HyperCore ledger hashes other top-up records claimed for their credit (decision 18 (g)), lower case. Read from
   * every record that parses, intact or not: a damaged record's claim only makes another credit less likely.
   */
  function otherClaims(planId) {
    const claimed = new Set();
    for (const entry of journal.list()) {
      if (entry.id === planId) continue;
      const hash = entry.record?.hyperCore?.ledgerHash;
      if (typeof hash === 'string') claimed.add(hash.toLowerCase());
    }
    return claimed;
  }

  /**
   * Decision 18 (g): the credit's ledger entry, journaled in this plan's record (its own field `hyperCore`) under the
   * plan lock, only over this plan's intact record with this transaction. Returns whether the record holds it.
   */
  async function claimCredit(record, credit) {
    if (record.hyperCore?.ledgerHash === credit.ledgerHash) return true;
    const release = journal.lock(record.plan.planId);
    if (!release) return false;
    try {
      const current = await loadPlan(record.plan.planId);
      if (current.error || current.record.tx?.hash !== record.tx.hash) return false;
      if (current.record.hyperCore) return current.record.hyperCore.ledgerHash === credit.ledgerHash;
      journal.save({
        ...current.record,
        hyperCore: {
          ledgerHash: credit.ledgerHash,
          ledgerTime: credit.ledgerTime,
          amount: credit.amount,
          fee: credit.fee,
          mintTxHash: credit.mintTxHash,
          claimedAt: new Date(now()).toISOString(),
        },
      });
      return true;
    } finally {
      release();
    }
  }

  /**
   * Decision 18 (g), (h): topup_status of a Hyperliquid CCTP deposit: `credited` only when the four proofs agree (and
   * the ledger entry is journaled as this plan's), `failed` only for a reverted receipt Circle lists nothing for, and
   * otherwise `pending` or `unknown` with what Circle reports. fundkit never relays the message.
   */
  async function cctpStatus(record) {
    const { plan } = record;
    const { planId } = plan;
    const network = NETWORKS[plan.network.key];
    const base = {
      planId,
      txHash: record.tx.hash,
      explorer: explorerLink(network, record.tx.hash),
      broadcast: record.state,
      ...(failureDetail(record) ? { broadcastNote: failureDetail(record).slice(2, -1) } : {}),
    };
    const { venue, needed } = await venueFor(plan.exchange, { tool: 'topup_status', arguments: { planId } });
    if (needed) {
      return {
        ...needed,
        ...base,
        message:
          `The CCTP deposit ${record.tx.hash} is journaled (${record.state}); fundkit never sends it again. Its credit is ` +
          `proved with the Hyperliquid wallet the signer gives: ${needed.message}.`,
      };
    }
    let proof;
    try {
      proof = await venue.proveCredit(plan, record.tx.hash, {
        claimed: otherClaims(planId),
        ownClaim: record.hyperCore?.ledgerHash ?? null,
      });
    } catch (proofError) {
      const message = redact(errorText(proofError), credentials.values());
      return {
        status: 'unknown',
        ...base,
        message: `the CCTP proofs could not be read now (${message}). Call topup_status again later; fundkit never sends this deposit again.`,
      };
    }
    const reported = {
      proofs: proof.proofs,
      ...(proof.circle ? { circle: proof.circle } : {}),
      ...(proof.unread ? { unavailable: [proof.unread] } : {}),
    };
    if (proof.state === 'credited') {
      const claimed = await claimCredit(record, proof.credit);
      if (!claimed) {
        return {
          status: 'unknown',
          ...base,
          ...reported,
          message:
            "the four proofs agree, but fundkit could not journal the ledger entry as this plan's (another call holds " +
            'the plan, or its record changed). Call topup_status again; fundkit never sends this deposit again.',
        };
      }
      return {
        status: 'credited',
        amount: proof.credit.amount,
        fee: proof.credit.fee,
        coin: 'USDC',
        ...base,
        ...reported,
        hyperCore: {
          ledgerHash: proof.credit.ledgerHash,
          ledgerTime: proof.credit.ledgerTime,
          mintTxHash: proof.credit.mintTxHash,
        },
        message:
          `${proof.credit.amount} USDC credited to the Hyperliquid wallet ${plan.route.recipient} (perpetuals); Circle's ` +
          `fee was ${proof.credit.fee} USDC. All four proofs agree: the Arbitrum receipt, Circle (complete, forwarded), ` +
          'the HyperEVM mint and the Hyperliquid ledger.',
      };
    }
    if (proof.state === 'failed') {
      return {
        status: 'failed',
        ...base,
        ...reported,
        reason: REVERTED,
        message: `${proof.reason}. fundkit never sends this deposit again.`,
      };
    }
    return {
      status: proof.state,
      ...base,
      ...reported,
      message:
        `${proof.reason}. fundkit never sends this deposit again and never relays the CCTP message itself; call ` +
        'topup_status again later.',
    };
  }

  /** The answer part for an Aster plan's journaled step 2. */
  function stepTwoSummary(record) {
    const { step2, plan } = record;
    const network = NETWORKS[plan.network.key];
    const hash = step2.tx.hash;
    return {
      status: step2.state === 'broadcast' ? 'sent' : 'unknown',
      txHash: hash,
      explorer: explorerLink(network, hash),
      from: plan.route.wallet,
      to: plan.route.vault,
      ...(step2.failure ? { broadcastNote: step2.failure.message } : {}),
    };
  }

  /**
   * Decisions 12 and 13: step 2 of an Aster top-up (the Aster wallet to the Aster vault), signed only once step 1's
   * receipt shows success and the USDT Transfer of the plan's amount from the hot wallet to the Aster wallet. Waits up
   * to `waitMs` for that receipt. The caller holds the plan lock. A step 2 already journaled is answered, never sent
   * again. Returns {status: 'sent' | 'unknown' | 'waiting' | 'blocked' | 'held', ...}.
   */
  async function asterStepTwo(planId, { waitMs = 0 } = {}) {
    const loaded = await loadPlan(planId);
    if (loaded.error) return { status: 'unknown', message: loaded.error.message };
    const { record } = loaded;
    const { plan } = record;
    if (record.step2 && record.step2.state !== 'reserved') return stepTwoSummary(record);
    const network = NETWORKS[plan.network.key];
    const chain = makeChain(network);
    const deadline = Date.now() + waitMs;
    let receipt = null;
    let readFailure = null;
    for (;;) {
      try {
        receipt = await chain.receipt(record.tx.hash);
        readFailure = null;
      } catch (readError) {
        readFailure = redact(errorText(readError), credentials.values());
      }
      if (receipt || Date.now() >= deadline) break;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(2_000, Math.max(50, deadline - Date.now()))),
      );
    }
    if (!receipt) {
      return {
        status: 'waiting',
        message:
          `step 1 (${record.tx.hash}) shows no receipt ${readFailure ? `(the read failed: ${readFailure})` : 'yet'}, so step 2 is not ` +
          'signed; topup_status sends it once step 1 shows the USDT in the Aster wallet.',
      };
    }
    if (receipt.status !== 'success') {
      return {
        status: 'blocked',
        reverted: receipt.status === 'reverted',
        message: `step 1's receipt reports ${receipt.status === 'reverted' ? 'a revert' : 'no recognisable status'}, so step 2 is never sent.`,
      };
    }
    const amount = BigInt(plan.amountUnits);
    const arrived = tokenTransfers(receipt, plan.token.contract).some(
      (transfer) =>
        transfer.from.toLowerCase() === plan.hotWallet.toLowerCase() &&
        transfer.to.toLowerCase() === plan.route.wallet.toLowerCase() &&
        transfer.value === amount,
    );
    if (!arrived) {
      return {
        status: 'blocked',
        message: `step 1's receipt holds no ${plan.token.symbol} Transfer of ${plan.amount} from the hot wallet to the Aster wallet, so step 2 is not sent.`,
      };
    }
    const signer = await credentials.ensureSigner();
    if (!signer) {
      return {
        status: 'waiting',
        error: 'HOT_WALLET_LOCKED',
        message: 'the wallet signer is not running; connect the Doppler Service Token and call topup_status.',
      };
    }
    if (signer.wallets?.aster?.address !== plan.route.wallet) {
      return {
        status: 'held',
        error: 'ASTER_WALLET_CHANGED',
        message: `the signer's Aster wallet is not the plan's ${plan.route.wallet} (or it is refused), so step 2 is not signed.`,
      };
    }
    try {
      const out = await sendWalletStep({
        journal,
        chain,
        network,
        token: plan.token,
        wallet: plan.route.wallet,
        to: plan.route.vault,
        amountUnits: amount,
        signer,
        owner: { planId, planHash: plan.hash },
        load: async () => {
          const current = await loadPlan(planId);
          if (
            current.error ||
            current.record.plan.hash !== plan.hash ||
            current.record.tx?.hash !== record.tx.hash
          ) {
            return null;
          }
          return current.record;
        },
        save: (next) => journal.save(next),
        read: () => journal.read(planId)?.text ?? null,
        log,
        now,
      });
      log(`plan ${planId} step 2 ${out.state}: ${out.hash}`);
      const current = await loadPlan(planId);
      if (!current.error && current.record.step2?.tx) return stepTwoSummary(current.record);
      return { status: 'unknown', txHash: out.hash, explorer: explorerLink(network, out.hash) };
    } catch (stepError) {
      const current = await loadPlan(planId);
      if (!current.error && current.record.step2?.tx) {
        return { ...stepTwoSummary(current.record), status: 'unknown' };
      }
      const message = redact(
        isHold(stepError) ? stepError.message : errorText(stepError),
        credentials.values(),
      );
      return {
        status: 'held',
        error: typeof stepError?.code === 'string' ? stepError.code : 'UNEXPECTED_ERROR',
        message: `${message}. Step 2 was not sent; topup_status tries it again.`,
      };
    }
  }

  /**
   * Decisions 13 and 22: topup_status of an Aster top-up. Before step 2: step 1's receipt, and step 2 sent once when it
   * shows the arrival. After: the DEPOSIT entry of the Aster history whose txHash is step 2's hash (credited for
   * SUCCESS, pending for PROCESSING, held for FAILED, unknown otherwise), naming the account it credited.
   */
  async function asterStatus(record) {
    const { plan } = record;
    const { planId } = plan;
    const network = NETWORKS[plan.network.key];
    const base = {
      planId,
      txHash: record.tx.hash,
      explorer: explorerLink(network, record.tx.hash),
      broadcast: record.state,
      ...(failureDetail(record) ? { broadcastNote: failureDetail(record).slice(2, -1) } : {}),
    };
    const { venue, needed } = await venueFor(plan.exchange, { tool: 'topup_status', arguments: { planId } });
    let current = record;
    if (!record.step2 || record.step2.state === 'reserved') {
      // Spec v3, decision 3: without both Aster keys nothing is signed, step 2 included.
      if (needed) {
        return {
          ...needed,
          ...base,
          message:
            `Step 1 (${record.tx.hash}) is journaled (${record.state}) and step 2 is not signed; topup_status sends it ` +
            `once the Aster keys are there: ${needed.message}.`,
        };
      }
      const release = journal.lock(planId);
      if (!release) {
        return {
          status: 'pending',
          ...base,
          message: `another call holds plan ${planId} now; call topup_status again.`,
        };
      }
      let step2;
      try {
        step2 = await asterStepTwo(planId, { waitMs: 0 });
      } finally {
        release();
      }
      if (step2.status === 'blocked') {
        return {
          status: step2.reverted ? 'failed' : 'unknown',
          ...base,
          step2,
          ...(step2.reverted ? { reason: REVERTED } : {}),
          message: `${step2.message} fundkit never sends step 1 again.`,
        };
      }
      if (step2.status === 'waiting' || step2.status === 'held') {
        // Nothing of step 2 was sent. Held: step 1 arrived and step 2 waits for what `step2.error` names (pending).
        // Waiting: step 1 shows no receipt here, which proves nothing; pending only while this node has it in its pool.
        let state = 'pending';
        if (step2.status === 'waiting') {
          let seen = null;
          try {
            seen = await makeChain(network).transaction(record.tx.hash);
          } catch {
            seen = null;
          }
          state =
            seen && (seen.blockNumber === null || seen.blockNumber === undefined) ? 'pending' : 'unknown';
        }
        return {
          status: state,
          ...base,
          step2,
          message: `Step 1 is journaled (${record.state}); ${step2.message}`,
        };
      }
      const reloaded = await loadPlan(planId);
      if (reloaded.error) return reloaded.error;
      current = reloaded.record;
      if (!current.step2?.tx) {
        return { status: 'unknown', ...base, step2, message: step2.message ?? 'step 2 is not journaled' };
      }
    }
    const step2 = stepTwoSummary(current);
    if (needed) {
      return {
        ...needed,
        ...base,
        step2,
        message: `Step 2 (${step2.txHash}) is journaled; the Aster credit is read once connected: ${needed.message}.`,
      };
    }
    let entry;
    try {
      entry = await venue.findStepTwo(step2.txHash);
    } catch (readError) {
      const message = redact(errorText(readError), credentials.values());
      return {
        status: 'unknown',
        ...base,
        step2,
        unavailable: [
          {
            part: 'exchange',
            error: typeof readError?.code === 'string' ? readError.code : 'READ_FAILED',
            message,
          },
        ],
        message: `The Aster history could not be read now (${message}); call topup_status again. fundkit never sends either step again.`,
      };
    }
    if (entry) {
      const answer = {
        status: entry.status,
        ...base,
        step2,
        exchangeStatus: entry.exchangeStatus,
        account: entry.account,
      };
      if (entry.status === 'credited') {
        return {
          ...answer,
          amount: entry.amount,
          message: `Aster credited ${entry.amount ?? plan.amount} USDT to the ${entry.account ?? 'named'} account (deposit ${step2.txHash}).`,
        };
      }
      if (entry.status === 'held') {
        return {
          ...answer,
          exchangeRejected: true,
          message: `Aster reports the deposit of step 2 as FAILED; contact Aster support with ${step2.txHash}. fundkit never sends it again.`,
        };
      }
      return { ...answer, ...(entry.reason ? { message: entry.reason } : {}) };
    }
    // Not listed: step 2's receipt tells what is known.
    const chain = makeChain(network);
    let receipt = null;
    try {
      receipt = await chain.receipt(step2.txHash);
    } catch {
      receipt = undefined;
    }
    if (receipt?.status === 'reverted') {
      return {
        status: 'failed',
        ...base,
        step2,
        reason: REVERTED,
        message:
          `step 2 (${step2.txHash}) reverted and Aster lists no deposit with its hash: the USDT stays in the Aster wallet ` +
          `${plan.route.wallet}. fundkit never sends step 2 again; see docs/troubleshooting.md, section "An Aster top-up between its steps".`,
      };
    }
    return {
      status: receipt?.status === 'success' ? 'pending' : 'unknown',
      ...base,
      step2,
      exchange: 'Aster lists no deposit with the hash of step 2 yet',
      message:
        receipt?.status === 'success'
          ? 'Step 2 is mined with success; Aster lists no deposit with its hash yet. Call topup_status again later.'
          : 'This RPC node shows no successful receipt of step 2 yet, and Aster lists no deposit with its hash. Check the explorer link; fundkit never sends it again.',
    };
  }

  return { prepare: warned(prepare), confirm: warned(confirm), status: warned(status) };
}
