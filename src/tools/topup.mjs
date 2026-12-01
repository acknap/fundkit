// topup_prepare, topup_confirm and topup_status.
//
// prepare  reads the destination network, its deposit address and minimum from the exchange
//          account, and the hot wallet's on-chain USDT balance, then journals a plan.
// confirm  shows exactly one card; only on approval it checks expiry, re-reads the deposit
//          address (it must be identical), takes the hot wallet's lock for the chain, signs,
//          journals the signed transaction (fsync) and broadcasts it once. A plan with a journaled
//          transaction is never signed or sent again, and no plan is signed while another plan's
//          journaled transaction on the same wallet and chain has a nonce the chain has not used.
// status   reads the receipt and the exchange's deposit record matched by transaction hash.

import { parseTransaction, decodeFunctionData, erc20Abi } from 'viem';
import { compareDecimal, formatUnits, parseAmount } from '../amount.mjs';
import { askApproval } from '../card.mjs';
import { errorText, isInsufficientFunds, nodeText } from '../chain.mjs';
import { exchangeLabel, normalizeExchange } from '../credentials/exchanges.mjs';
import { hold, isHold } from '../errors.mjs';
import { redact } from '../log.mjs';
import { NETWORKS, explorerLink } from '../networks.mjs';
import { buildPlan, isExpired, isPlanId, planHash } from '../plan.mjs';
import { chooseNetwork } from '../venues/choose.mjs';
import { LOOKUP_MARGIN_MS, sameHash } from '../venues/common.mjs';

const NOTHING_SENT = 'Nothing was sent.';
/** Journal states at or after signing: the record's transaction may have been sent. */
const SIGNED_STATES = new Set(['signed', 'broadcast', 'unknown', 'rejected']);

/** How long a confirm waits for another confirm on the same wallet and chain (signing, broadcast). */
const WALLET_LOCK_WAIT_MS = 30_000;

function holdBody(error, extra = {}) {
  return {
    error: error.code,
    hold: true,
    message: error.message,
    nothingSent: true,
    ...(error.blockingPlan ? { blockingPlan: error.blockingPlan } : {}),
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
      return {
        needed: credentials.credentialsNeeded([exchange], {
          resume,
          why: credentials.lastProblem ?? undefined,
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
        message: 'exchange must be binance or bybit',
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
      const { network, status: networkStatus } = await fromExchange(label, 'read its USDT networks', () =>
        chooseNetwork(venue, args.network),
      );
      const amountUnits = parseAmount(args.amount, network.decimals);
      if (networkStatus.minimum.known && compareDecimal(args.amount, networkStatus.minimum.value) < 0) {
        throw hold(
          'BELOW_DEPOSIT_MINIMUM',
          `${label} credits USDT deposits on ${network.label} from ${networkStatus.minimum.value} USDT ` +
            `(${networkStatus.minimum.field}); ${args.amount} USDT is below it`,
        );
      }
      const dust = networkStatus.dust ?? null;
      if (dust && compareDecimal(args.amount, dust.value) <= 0) {
        throw hold(
          'BELOW_DEPOSIT_DUST',
          `${label} reports ${dust.field} ${dust.value} USDT on ${network.label}; ${args.amount} USDT is at ` +
            `or below it. ${label} documents no meaning for that field, so it is not the minimum, but ` +
            'fundkit does not send at or below it',
        );
      }
      const deposit = await fromExchange(label, 'read the deposit address', () =>
        venue.depositAddress(network),
      );
      if (deposit.address.toLowerCase() === signer.address.toLowerCase()) {
        throw hold(
          'ADDRESS_IS_HOT_WALLET',
          `${label} returned the hot wallet's own address as the deposit address`,
        );
      }
      const chain = makeChain(network);
      await chain.checkChainId();
      await checkDecimals(chain, network);
      const balance = await chain.tokenBalance(signer.address);
      if (amountUnits > balance) {
        throw hold(
          'INSUFFICIENT_BALANCE',
          `the hot wallet ${signer.address} holds ${formatUnits(balance, network.decimals)} USDT on ` +
            `${network.label}, less than ${args.amount} USDT`,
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
        balance: formatUnits(balance, network.decimals),
        minimum: networkStatus.minimum,
        dust,
        now: now(),
      });
      journal.save({ version: 1, state: 'prepared', plan });
      log(`plan ${plan.planId} prepared: ${plan.amount} USDT to ${exchange} on ${network.key}`);
      return {
        status: 'planned',
        plan,
        next:
          'Show the owner every plan field (amount, exchange, network, deposit address with its source and ' +
          'read time, hot-wallet balance, minimum, dust threshold if any, expiry), then call topup_confirm with plan.planId. ' +
          'fundkit opens one confirmation card; only the owner approves it.',
      };
    } catch (error) {
      return refusal(error);
    }
  }

  async function checkDecimals(chain, network) {
    const decimals = await chain.tokenDecimals();
    if (Number(decimals) !== network.decimals) {
      throw hold(
        'DECIMALS_MISMATCH',
        `USDT at ${network.usdt} on ${network.label} reports ${decimals} decimals, not ${network.decimals}`,
      );
    }
  }

  function loadPlan(planId) {
    if (!isPlanId(planId)) {
      return { error: { error: 'PLAN_UNKNOWN', message: 'that is not a fundkit plan id' } };
    }
    const record = journal.load(planId);
    if (!record) return { error: { error: 'PLAN_UNKNOWN', message: `no plan ${planId} in the journal` } };
    if (!intact(record)) return { error: corrupt(record, planId, 'fails its hash check') };
    return { record };
  }

  function intact(record) {
    try {
      return Boolean(record.plan) && record.plan.hash === planHash(record.plan);
    } catch {
      return false;
    }
  }

  /**
   * PLAN_CORRUPT for a journal record that fails its integrity check: never signed or sent again.
   * When the record holds a transaction, or a state at or after signing, it may have been sent:
   * its hash is reported as the damaged record gives it, and the payment status is unknown.
   */
  function corrupt(record, planId, what) {
    const holdsTx = Boolean(record?.tx) || SIGNED_STATES.has(record?.state);
    if (!holdsTx) {
      return {
        error: 'PLAN_CORRUPT',
        message: `the journaled plan ${planId} ${what}; it holds no transaction. ${NOTHING_SENT}`,
        nothingSent: true,
        planId,
      };
    }
    const hash = typeof record.tx?.hash === 'string' ? record.tx.hash : null;
    const key = record.plan?.network?.key;
    const network = typeof key === 'string' && Object.hasOwn(NETWORKS, key) ? NETWORKS[key] : null;
    return {
      error: 'PLAN_CORRUPT',
      status: 'unknown',
      planId,
      ...(hash
        ? {
            txHash: hash,
            txHashSource: 'a damaged journal record (it fails its integrity check; not verified)',
          }
        : {}),
      ...(hash && network ? { explorer: explorerLink(network, hash) } : {}),
      journalState: typeof record.state === 'string' ? record.state : null,
      message:
        `the journaled plan ${planId} ${what}, so fundkit signs and sends nothing more for it. The damaged ` +
        `record holds a transaction${hash ? ` (${hash}, as the damaged record gives it)` : ''}, journaled as ` +
        `${JSON.stringify(record.state ?? null)}: it may have been sent, and its payment status is unknown. ` +
        `${hash ? 'Check the explorer link for that hash' : 'Check the hot wallet on a block explorer'}; ` +
        'fundkit never signs or sends this plan again.',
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
        message: `${plan.amount} USDT sent to ${plan.exchangeLabel} on ${plan.network.label}. Use topup_status to follow the credit.`,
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

  function finalRefusal(record, code, message) {
    journal.save({ ...record, state: 'refused', refusal: { code, message } });
    return { error: code, hold: true, message, nothingSent: true, planId: record.plan.planId };
  }

  async function confirm({ planId }) {
    const loaded = loadPlan(planId);
    if (loaded.error) return loaded.error;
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
      return await confirmLocked(planId, progress);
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

  /** The answer for a record that is past `prepared` (a journaled transaction or a refusal), or null. */
  function settled(record, planId) {
    if (record.tx) return journaled(record, true);
    if (record.state === 'refused') {
      return { ...record.refusal, error: record.refusal.code, hold: true, nothingSent: true, planId };
    }
    if (record.state !== 'prepared') {
      return {
        error: 'PLAN_STATE_UNKNOWN',
        hold: true,
        nothingSent: true,
        planId,
        message: `plan ${planId} is journaled as ${JSON.stringify(record.state)} without a transaction; fundkit does not sign it. ${NOTHING_SENT}`,
      };
    }
    return null;
  }

  async function confirmLocked(planId, progress) {
    const loaded = loadPlan(planId);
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

    const answer = await askApproval(server, plan, { now: now() });
    if (answer === 'no-answer') {
      // Not the owner's decision: nothing is journaled, so the plan stays confirmable until expiry.
      log(`plan ${planId}: the card got no answer`);
      return {
        error: 'CARD_NO_ANSWER',
        hold: true,
        nothingSent: true,
        planId,
        message:
          `The confirmation card got no answer (it timed out or the client could not show it). ${NOTHING_SENT} ` +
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
    // The card may have been open for minutes: read the plan's journal record again (this confirm
    // still holds the plan's lock) and sign only if it is still `prepared`.
    const reread = loadPlan(planId);
    if (reread.error) return reread.error;
    if (reread.record.plan.hash !== plan.hash) {
      return corrupt(reread.record, planId, 'changed while the card was open');
    }
    record = reread.record;
    const changed = settled(record, planId);
    if (changed) {
      log(`plan ${planId} is no longer prepared after approval (${record.state}); not signed`);
      return changed;
    }
    if (isExpired(plan, now())) {
      return finalRefusal(
        record,
        'PLAN_EXPIRED',
        `plan ${planId} expired at ${plan.expiresAt} before approval. ${NOTHING_SENT}`,
      );
    }
    const label = plan.exchangeLabel;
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
    await chain.checkChainId();
    await checkDecimals(chain, network);
    const amountUnits = BigInt(plan.amountUnits);
    const balance = await chain.tokenBalance(plan.hotWallet);
    if (amountUnits > balance) {
      throw hold(
        'INSUFFICIENT_BALANCE',
        `the hot wallet now holds ${formatUnits(balance, network.decimals)} USDT on ${network.label}, less than ${plan.amount} USDT. ${NOTHING_SENT}`,
      );
    }
    // The wallet's nonces on this chain belong to one confirm at a time, in every process: the
    // lock is held from the nonce choice through journaling the signed transaction and the
    // broadcast attempt.
    const releaseWallet = await walletLock(network, plan.hotWallet);
    if (!releaseWallet) {
      throw hold(
        'WALLET_BUSY',
        `another confirmation is signing or broadcasting from the hot wallet on ${network.label} right now, ` +
          `so this plan was not signed. ${NOTHING_SENT} Call topup_confirm again in a moment; the plan is ` +
          `valid until ${plan.expiresAt}.`,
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
   * The journaled transactions of other plans from this plan's hot wallet on this network. Holds
   * EARLIER_TRANSFER_UNRESOLVED while any of them has a nonce the chain has not used yet (or an
   * unreadable one), naming that plan; otherwise returns {next, others}: the lowest nonce above
   * all of them (or null) and the list, for the duplicate check.
   */
  async function walletNonces(plan, network, chain) {
    const wallet = plan.hotWallet.toLowerCase();
    const others = [];
    for (const { id, record } of journal.list()) {
      if (id === plan.planId) continue;
      if (!record) {
        log(`journal file of ${id} is not readable JSON; ignored for the nonce check`);
        continue;
      }
      if (!record.tx) continue;
      let tx = null;
      try {
        tx = parseTransaction(record.tx.raw);
      } catch {
        // An unreadable transaction: its nonce is unknown, so it counts as unresolved below.
      }
      const chainId = tx?.chainId ?? record.plan?.network?.chainId;
      const from = typeof record.plan?.hotWallet === 'string' ? record.plan.hotWallet.toLowerCase() : null;
      if (chainId !== network.chainId || from !== wallet) continue;
      others.push({
        planId: id,
        txHash: typeof record.tx.hash === 'string' ? record.tx.hash : null,
        journalState: typeof record.state === 'string' ? record.state : null,
        nonce: typeof tx?.nonce === 'number' ? tx.nonce : null,
      });
    }
    if (others.length === 0) return { next: null, others };
    await chain.checkChainId();
    const confirmed = await chain.confirmedNonce(plan.hotWallet);
    const blocking = others.find((other) => other.nonce === null || other.nonce >= confirmed);
    if (blocking) {
      const explorer = blocking.txHash ? explorerLink(network, blocking.txHash) : null;
      throw hold(
        'EARLIER_TRANSFER_UNRESOLVED',
        `plan ${blocking.planId} has a journaled transaction ${blocking.txHash ?? '(hash unreadable)'} ` +
          `(nonce ${blocking.nonce ?? 'unreadable'}, journaled as ${JSON.stringify(blocking.journalState)}) from ` +
          `this hot wallet on ${network.label} that the chain has not used yet (the wallet's confirmed nonce ` +
          `is ${confirmed}). fundkit signs nothing more from this wallet on this chain until that nonce is ` +
          `used on chain, so this plan was not signed. ${NOTHING_SENT} Check plan ${blocking.planId} with ` +
          'topup_status and its explorer link; once that transaction is mined (or another transaction from ' +
          `the wallet uses nonce ${blocking.nonce ?? 'it'}), call topup_confirm for this plan again before it ` +
          `expires at ${plan.expiresAt}.`,
        { blockingPlan: { ...blocking, ...(explorer ? { explorer } : {}) } },
      );
    }
    return { next: Math.max(...others.map((other) => other.nonce)) + 1, others };
  }

  async function signAndBroadcast({ record, plan, network, chain, signer, amountUnits, progress }) {
    const { planId } = plan;
    const { next, others } = await walletNonces(plan, network, chain);
    const pending = await chain.nonce(plan.hotWallet);
    const nonce = next === null ? pending : Math.max(pending, next);
    const fees = await chain.fees();
    let gas;
    try {
      gas = await chain.estimateTransferGas({
        from: plan.hotWallet,
        to: plan.depositAddress.address,
        amountUnits,
      });
    } catch (estimateError) {
      throw gasHold('GAS_ESTIMATE_FAILED', 'the network fee estimate failed', estimateError, network, plan);
    }
    const signed = await signer.signTransfer({
      chainId: network.chainId,
      token: network.usdt,
      to: plan.depositAddress.address,
      amountUnits,
      nonce,
      gas: (gas * 12n) / 10n,
      ...fees,
    });
    checkSigned(signed.raw, plan, network);
    const twin = others.find((other) => other.txHash === signed.hash);
    if (twin) {
      throw hold(
        'DUPLICATE_TRANSACTION',
        `the signed transaction is already journaled for plan ${twin.planId}, so it is not journaled or sent ` +
          `for this plan. ${NOTHING_SENT}`,
      );
    }

    // Journal first (fsync), broadcast second: from here on this plan is never signed again. If this
    // save fails, the broadcast is never attempted, so nothing was sent.
    const sent = {
      ...record,
      state: 'signed',
      tx: { raw: signed.raw, hash: signed.hash, signedAt: new Date().toISOString() },
    };
    journal.save(sent);
    progress.signed = sent;
    log(`plan ${planId} signed: ${signed.hash}`);
    let outcome;
    try {
      await chain.broadcast(signed.raw);
      outcome = { state: 'broadcast', broadcastAt: new Date().toISOString() };
    } catch (broadcastError) {
      // Any error answer or failure of eth_sendRawTransaction: the node may still have taken the
      // transaction (or relayed it), so the outcome is unknown, never "not sent".
      outcome = {
        state: 'unknown',
        failure: { code: 'BROADCAST_UNKNOWN', message: broadcastErrorText(broadcastError, network, plan) },
      };
    }
    const final = { ...sent, ...outcome };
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

  /** Defense in depth: the signed transaction is exactly the plan's transfer. */
  function checkSigned(raw, plan, network) {
    const tx = parseTransaction(raw);
    const call = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    const ok =
      tx.chainId === network.chainId &&
      tx.to?.toLowerCase() === network.usdt.toLowerCase() &&
      (tx.value ?? 0n) === 0n &&
      call.functionName === 'transfer' &&
      call.args[0].toLowerCase() === plan.depositAddress.address.toLowerCase() &&
      call.args[1] === BigInt(plan.amountUnits);
    if (!ok) {
      throw hold('SIGNED_TX_MISMATCH', `the signed transaction does not match the plan. ${NOTHING_SENT}`);
    }
  }

  async function status({ planId }) {
    const { record, error } = loadPlan(planId);
    if (error) return error;
    const { plan } = record;
    if (!record.tx) {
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
    const twin = earlierTwin(planId, record);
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
    try {
      // Every journaled transaction (sent, unknown, signed, or a legacy 'rejected') is looked up on
      // chain by its hash first. Only a receipt that shows a revert is `failed`. A missing receipt
      // proves nothing (a load-balanced or pruned node may lack it even for a mined transaction), so
      // then the exchange is asked too, and without its record the answer is `pending` or `unknown`.
      const chain = makeChain(network);
      const receipt = await chain.receipt(record.tx.hash);
      // viem maps the receipt's status 0x1 to 'success' and 0x0 to 'reverted'; a missing status is
      // null and any other value undefined. Only an explicit revert proves the transfer failed.
      const blockNumber = receipt?.blockNumber?.toString() ?? null;
      if (receipt && receipt.status === 'reverted') {
        return {
          status: 'failed',
          ...base,
          onChain: { mined: true, success: false, blockNumber },
          reason: 'the transaction reverted on-chain; no USDT moved',
        };
      }
      const success = receipt?.status === 'success';
      let onChain;
      if (receipt) {
        onChain = { mined: true, receiptVisible: true, success: success ? true : null, blockNumber };
      } else {
        // `mined: false` means only that this RPC node shows no receipt.
        const txNonce = parseTransaction(record.tx.raw).nonce;
        const seenByNode = Boolean(await chain.transaction(record.tx.hash));
        onChain = { mined: false, receiptVisible: false, seenByNode, nonce: txNonce };
      }
      const { venue, needed } = await venueFor(plan.exchange, {
        tool: 'topup_status',
        arguments: { planId },
      });
      if (needed) return awaitingCredit(needed, { record, base, onChain });
      const deposit = await fromExchange(plan.exchangeLabel, 'read its deposit records', () =>
        venue.findDeposit(network, record.tx.hash, {
          since: Date.parse(plan.createdAt) - LOOKUP_MARGIN_MS,
        }),
      );
      if (receipt) {
        if (deposit) return { ...depositAnswer(deposit), ...base, onChain };
        if (success) {
          return {
            status: 'pending',
            ...base,
            onChain,
            exchange: `${plan.exchangeLabel} lists no deposit with this transaction hash yet`,
          };
        }
        return {
          status: 'unknown',
          ...base,
          onChain,
          message:
            `this RPC node returned a receipt for the transaction (block ${blockNumber ?? 'not given'}) ` +
            'without a recognisable status, so fundkit cannot tell from it whether the transfer succeeded; ' +
            `${plan.exchangeLabel} lists no deposit with this hash yet. Check the explorer link; fundkit ` +
            'never sends it again.',
        };
      }
      if (deposit) {
        // The exchange lists this hash, so the transaction is on chain whatever this node shows.
        return {
          ...depositAnswer(deposit),
          ...base,
          onChain,
          note: `this RPC node shows no receipt for the transaction, but ${plan.exchangeLabel} lists it`,
        };
      }
      if (onChain.seenByNode) {
        return {
          status: 'pending',
          ...base,
          onChain,
          exchange: 'the transaction is not mined yet, so the exchange cannot list it',
        };
      }
      const txNonce = onChain.nonce;
      const usedNonces = await chain.confirmedNonce(plan.hotWallet);
      return {
        status: 'unknown',
        ...base,
        onChain: { ...onChain, confirmedNonce: usedNonces },
        message:
          usedNonces > txNonce
            ? `this RPC node shows no receipt and no transaction for this hash, and the hot wallet's nonce ` +
              `${txNonce} has moved on (confirmed nonce ${usedNonces}); ${plan.exchangeLabel} lists no deposit ` +
              'with this hash. Some RPC nodes lack receipts of mined transactions, so fundkit cannot tell ' +
              'whether it was mined or replaced: check the explorer link. fundkit never sends it again.'
            : `this RPC node shows no receipt and no transaction for this hash, and nonce ${txNonce} is still ` +
              'unused: it may not have reached the network, or not yet this node. Check the explorer link; ' +
              'fundkit never sends it again.',
      };
    } catch (statusError) {
      // A failed read says nothing about the transaction: never "nothing sent" here.
      const message = redact(errorText(statusError), credentials.values());
      if (!isHold(statusError)) log(`status read failed: ${message}`);
      return {
        error: typeof statusError?.code === 'string' ? statusError.code : 'STATUS_UNAVAILABLE',
        message: `${message}. The transaction's state could not be read now; try topup_status again.`,
        ...base,
      };
    }
  }

  /** The id of another plan whose journal holds the same transaction and signed it earlier, or null. */
  function earlierTwin(planId, record) {
    const key = (entry) => [String(entry.record.tx.signedAt ?? ''), entry.id];
    const mine = key({ id: planId, record });
    for (const entry of journal.list()) {
      if (entry.id === planId || !entry.record?.tx || !sameHash(entry.record.tx.hash, record.tx.hash)) {
        continue;
      }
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
  function awaitingCredit(needed, { record, base, onChain }) {
    const label = record.plan.exchangeLabel;
    let seen;
    if (onChain.receiptVisible && onChain.success) {
      seen = `mined in block ${onChain.blockNumber}, receipt status success`;
    } else if (onChain.receiptVisible) {
      seen = `this RPC node returned a receipt (block ${onChain.blockNumber ?? 'not given'}) without a recognisable status`;
    } else if (onChain.seenByNode) {
      seen = "in the node's pool, not mined yet";
    } else {
      seen = 'this RPC node shows no receipt and no transaction for this hash yet';
    }
    return {
      ...needed,
      ...base,
      onChain,
      message:
        `The transfer's transaction ${record.tx.hash} is journaled (${record.state}); on chain: ${seen}. ` +
        `The ${label} credit is not verified yet: ${needed.message}.`,
      awaiting: `the ${label} deposit record for this hash (the exchange credit); reading it needs ${label} API credentials in this session`,
      next:
        'Tell the owner the transaction hash, the explorer link and what the chain shows, and that the exchange ' +
        'credit is not verified yet. Then show choiceStep (one question, two options, Doppler Service Token ' +
        'first); only the option the operator selects runs. Once connected, call resume.tool with ' +
        'resume.arguments to finish this status check. fundkit never sends this transaction again.',
    };
  }

  /** The exchange's deposit record as a status answer. */
  function depositAnswer(deposit) {
    return {
      status: deposit.status,
      ...(deposit.status === 'credited' ? { amount: deposit.amount } : { depositAmount: deposit.amount }),
      exchangeStatus: deposit.exchangeStatus,
    };
  }

  return { prepare, confirm, status };
}
