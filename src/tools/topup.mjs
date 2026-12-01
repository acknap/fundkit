// topup_prepare, topup_confirm and topup_status.
//
// prepare  reads the destination network, its deposit address and minimum from the exchange
//          account, and the hot wallet's on-chain USDT balance, then journals a plan.
// confirm  shows exactly one card; only on approval it checks expiry, re-reads the deposit
//          address (it must be identical), signs, journals the signed transaction (fsync) and
//          broadcasts it once. A plan with a journaled transaction is never signed or sent again.
// status   reads the receipt and the exchange's deposit record matched by transaction hash.

import { parseTransaction, decodeFunctionData, erc20Abi } from 'viem';
import { formatUnits, parseAmount } from '../amount.mjs';
import { askApproval } from '../card.mjs';
import { broadcastOutcome, errorText, isInsufficientFunds } from '../chain.mjs';
import { exchangeLabel, normalizeExchange } from '../credentials/exchanges.mjs';
import { hold, isHold } from '../errors.mjs';
import { redact } from '../log.mjs';
import { NETWORKS, explorerLink } from '../networks.mjs';
import { buildPlan, isExpired, isPlanId, planHash } from '../plan.mjs';
import { chooseNetwork } from '../venues/choose.mjs';
import { LOOKUP_MARGIN_MS } from '../venues/common.mjs';

const NOTHING_SENT = 'Nothing was sent.';
const DECIMAL_SCALE = 36;

/** An exact decimal string as integer units at a common scale, for comparisons. */
function scaled(decimal) {
  const [whole, fraction = ''] = decimal.split('.');
  return BigInt(whole) * 10n ** BigInt(DECIMAL_SCALE) + BigInt(fraction.padEnd(DECIMAL_SCALE, '0') || '0');
}

function holdBody(error, extra = {}) {
  return { error: error.code, hold: true, message: error.message, nothingSent: true, ...extra };
}

export function createTopupTools({ server, credentials, journal, makeVenue, makeChain, now, log }) {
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
      if (networkStatus.minimum.known && scaled(args.amount) < scaled(networkStatus.minimum.value)) {
        throw hold(
          'BELOW_DEPOSIT_MINIMUM',
          `${label} credits USDT deposits on ${network.label} from ${networkStatus.minimum.value} USDT ` +
            `(${networkStatus.minimum.field}); ${args.amount} USDT is below it`,
        );
      }
      const dust = networkStatus.dust ?? null;
      if (dust && scaled(args.amount) <= scaled(dust.value)) {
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
    if (record.plan?.hash !== planHash(record.plan)) {
      return {
        error: {
          error: 'PLAN_CORRUPT',
          message: `the journaled plan ${planId} fails its hash check`,
          nothingSent: true,
        },
      };
    }
    return { record };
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
    if (record.state === 'rejected') {
      return {
        error: record.failure?.code ?? 'BROADCAST_REJECTED',
        message: record.failure?.message ?? `The network refused the transaction. ${NOTHING_SENT}`,
        nothingSent: true,
        ...base,
      };
    }
    return {
      status: 'unknown',
      ...base,
      message:
        'The broadcast outcome is unknown: the transaction may or may not have reached the network. fundkit ' +
        'never sends it again. Use topup_status (and the explorer link) to see whether it was mined.',
    };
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
    try {
      return await confirmLocked(planId);
    } catch (error) {
      return refusal(error, { planId });
    } finally {
      release();
    }
  }

  async function confirmLocked(planId) {
    const { record, error } = loadPlan(planId);
    if (error) return error;
    const { plan } = record;
    if (record.tx) return journaled(record, true);
    if (record.state === 'refused') {
      return { ...record.refusal, error: record.refusal.code, hold: true, nothingSent: true, planId };
    }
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
    const chain = makeChain(network);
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
    const nonce = await chain.nonce(plan.hotWallet);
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

    // Journal first (fsync), broadcast second: from here on this plan is never signed again.
    const sent = {
      ...record,
      state: 'signed',
      tx: { raw: signed.raw, hash: signed.hash, signedAt: new Date().toISOString() },
    };
    journal.save(sent);
    log(`plan ${planId} signed: ${signed.hash}`);
    try {
      await chain.broadcast(signed.raw);
    } catch (broadcastError) {
      const outcome = broadcastOutcome(broadcastError);
      if (outcome === 'rejected') {
        const failure = gasHold(
          'BROADCAST_REJECTED',
          'the network refused the transaction',
          broadcastError,
          network,
          plan,
        );
        journal.save({
          ...sent,
          state: 'rejected',
          failure: { code: failure.code, message: failure.message },
        });
        log(`plan ${planId} broadcast rejected`);
        return journaled(
          { ...sent, state: 'rejected', failure: { code: failure.code, message: failure.message } },
          false,
        );
      }
      journal.save({
        ...sent,
        state: 'unknown',
        failure: { code: 'BROADCAST_UNKNOWN', message: errorText(broadcastError) },
      });
      log(`plan ${planId} broadcast outcome unknown`);
      return journaled({ ...sent, state: 'unknown' }, false);
    }
    journal.save({ ...sent, state: 'broadcast', broadcastAt: new Date().toISOString() });
    log(`plan ${planId} broadcast: ${signed.hash}`);
    return journaled({ ...sent, state: 'broadcast' }, false);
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
            : `plan ${planId} has not been confirmed; nothing was sent`,
        nothingSent: true,
        planId,
      };
    }
    const network = NETWORKS[plan.network.key];
    const base = {
      planId,
      txHash: record.tx.hash,
      explorer: explorerLink(network, record.tx.hash),
      broadcast: record.state,
    };
    if (record.state === 'rejected') {
      return {
        status: 'failed',
        ...base,
        reason: record.failure?.message ?? 'the network refused the transaction',
      };
    }
    try {
      const chain = makeChain(network);
      const receipt = await chain.receipt(record.tx.hash);
      const onChain = receipt
        ? { mined: true, success: receipt.status === 'success', blockNumber: receipt.blockNumber.toString() }
        : { mined: false, seenByNode: Boolean(await chain.transaction(record.tx.hash)) };
      if (receipt && receipt.status !== 'success') {
        return {
          status: 'failed',
          ...base,
          onChain,
          reason: 'the transaction reverted on-chain; no USDT moved',
        };
      }
      const { venue, needed } = await venueFor(plan.exchange, {
        tool: 'topup_status',
        arguments: { planId },
      });
      if (needed) return needed;
      const deposit = await fromExchange(plan.exchangeLabel, 'read its deposit records', () =>
        venue.findDeposit(network, record.tx.hash, {
          since: Date.parse(plan.createdAt) - LOOKUP_MARGIN_MS,
        }),
      );
      if (!deposit) {
        return {
          status: 'pending',
          ...base,
          onChain,
          exchange: `${plan.exchangeLabel} lists no deposit with this transaction hash yet`,
        };
      }
      return {
        status: deposit.status,
        ...base,
        onChain,
        ...(deposit.status === 'credited' ? { amount: deposit.amount } : { depositAmount: deposit.amount }),
        exchangeStatus: deposit.exchangeStatus,
      };
    } catch (statusError) {
      return refusal(statusError, { ...base, nothingSent: undefined });
    }
  }

  return { prepare, confirm, status };
}
