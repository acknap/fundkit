// Step 2 of an Aster route: one ERC-20 USDT transfer from the Aster wallet (spec "Hyperliquid and Aster in fundkit"
// v2, decisions 10 to 14): to the Aster vault of the network (a top-up) or to the hot wallet (a withdrawal). It follows
// the rules of the hot wallet's own transfers (AGENTS.md, "Rules"): under the Aster wallet's lock for the chain, the
// nonce is chosen above every other journaled transaction of that wallet (top-up and withdrawal records alike) and
// never while one of them has a nonce the chain has not used; the reservation is journaled (durable) in the record's
// `step2` before the signer is asked; the signed transaction is journaled and read back intact before its one
// broadcast; anything but the node answering with the transaction's own hash is `unknown` with the hash. A step 2 that
// is journaled as signed is never signed or sent again. A reservation that ends without a signed transaction is
// cleared, so a later call chooses its nonce again.

import { decodeFunctionData, erc20Abi, keccak256, parseTransaction, recoverTransactionAddress } from 'viem';
import { formatUnits } from './amount.mjs';
import {
  errorText,
  gasLimitFor,
  isInsufficientFunds,
  maxNetworkFee,
  NATIVE_DECIMALS,
  nodeText,
} from './chain.mjs';
import { hold } from './errors.mjs';
import { inspectRecord } from './record.mjs';
import { inspectWithdrawal } from './withdrawals/record.mjs';

const LOCK_WAIT_MS = 30_000;

const lower = (value) => String(value).toLowerCase();

/** Whether a withdrawal record's step 2 transaction was signed by `wallet` (the async part of its checks). */
async function signedBy(raw, wallet) {
  try {
    return lower(await recoverTransactionAddress({ serializedTransaction: raw })) === lower(wallet);
  } catch {
    return false;
  }
}

/**
 * The other journaled, signed step-2 transactions of the exchange wallet `address` on `chainId`, from intact top-up
 * and withdrawal records ({id, nonce, hash, state}). A damaged record contributes nothing (it blocks only its own plan).
 */
export async function exchangeWalletTransactions(journal, address, chainId, exceptId) {
  const out = [];
  for (const entry of journal.list()) {
    if (entry.id === exceptId) continue;
    const info = await inspectRecord(entry);
    const step = info.trusted ? info.step2 : null;
    if (
      !step ||
      step.state === 'reserved' ||
      lower(step.wallet) !== lower(address) ||
      step.chainId !== chainId
    ) {
      continue;
    }
    out.push({ id: entry.id, nonce: step.nonce, hash: step.hash, state: step.state });
  }
  for (const entry of journal.listWithdrawals()) {
    if (entry.id === exceptId) continue;
    const info = inspectWithdrawal(entry);
    const step = info.trusted ? info.record.step2 : null;
    if (!step || step.state === 'reserved' || !step.tx) continue;
    const reservation = step.nonceReservation;
    if (lower(reservation.wallet) !== lower(address) || reservation.chainId !== chainId) continue;
    if (!(await signedBy(step.tx.raw, address))) continue;
    out.push({ id: entry.id, nonce: reservation.nonce, hash: step.tx.hash, state: step.state });
  }
  return out;
}

/** Hold until the wallet's lock for `chainId` is free (at most `waitMs`), or null. */
async function walletLock(journal, chainId, address, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const release = journal.walletLock(chainId, address);
    if (release || Date.now() >= deadline) return release;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The checks of a signed step 2 against what was asked: chain, nonce, token, recipient, amount, signer, hash. */
async function checkSigned(signed, { network, token, to, amountUnits, nonce, wallet }) {
  const problems = [];
  if (typeof signed?.raw !== 'string' || lower(signed.hash) !== lower(keccak256(signed.raw))) {
    return ["the signer's hash is not the hash of its transaction"];
  }
  const tx = parseTransaction(signed.raw);
  if (tx.chainId !== network.chainId) problems.push('chain id');
  if (tx.nonce !== nonce) problems.push('nonce');
  if (lower(tx.to) !== lower(token.contract)) problems.push('token contract');
  if ((tx.value ?? 0n) !== 0n) problems.push('value');
  let call = null;
  try {
    call = decodeFunctionData({ abi: erc20Abi, data: tx.data });
  } catch {
    call = null;
  }
  if (
    !call ||
    call.functionName !== 'transfer' ||
    lower(call.args[0]) !== lower(to) ||
    call.args[1] !== amountUnits
  ) {
    problems.push('transfer');
  }
  if (!(await signedBy(signed.raw, wallet))) problems.push('signer');
  return problems;
}

/**
 * Send step 2 once. `owner`: {planId | withdrawalId, planHash}; `load()`: the owner's record as it is now, or null when
 * it is no longer intact; `save(record)`: journal it and return the text written; `read()`: the text now on disk. The
 * caller holds the owner's lock. Returns {state: 'broadcast' | 'unknown', hash, failure?} once a signed step 2 is
 * journaled; throws a hold (nothing signed, reservation cleared) before that.
 */
export async function sendWalletStep({
  journal,
  chain,
  network,
  token,
  wallet,
  to,
  amountUnits,
  signer,
  owner,
  load,
  save,
  read,
  log = () => {},
  lockWaitMs = LOCK_WAIT_MS,
  now = Date.now,
}) {
  const release = await walletLock(journal, network.chainId, wallet, lockWaitMs);
  if (!release) {
    throw hold(
      'WALLET_BUSY',
      `the Aster wallet's lock on ${network.label} stayed held, so step 2 was not signed; call the status tool again`,
    );
  }
  let reserved = null;
  let signedRecord = null;
  try {
    // The nonce above every other journaled transaction of the Aster wallet, never while one is unmined.
    const others = await exchangeWalletTransactions(
      journal,
      wallet,
      network.chainId,
      owner.planId ?? owner.withdrawalId,
    );
    let next = null;
    if (others.length > 0) {
      await chain.checkChainId();
      const confirmed = await chain.confirmedNonce(wallet);
      const blocking = others.find((other) => other.nonce >= confirmed);
      if (blocking) {
        throw hold(
          'EARLIER_TRANSFER_UNRESOLVED',
          `${blocking.id} has a journaled transaction ${blocking.hash} (nonce ${blocking.nonce}) from the Aster wallet on ` +
            `${network.label} that the chain has not used yet (confirmed nonce ${confirmed}), so step 2 was not signed. ` +
            'Once that transaction is mined, call the status tool again.',
        );
      }
      next = Math.max(...others.map((other) => other.nonce)) + 1;
    }
    const pending = await chain.nonce(wallet);
    const nonce = next === null ? pending : Math.max(pending, next);
    // Decision 11: the Aster wallet's native coin pays step 2's network fee.
    const fees = await chain.fees();
    let estimate;
    try {
      estimate = await chain.estimateTransferGas({ from: wallet, to, amountUnits, token });
    } catch (error) {
      throw hold(
        'GAS_ESTIMATE_FAILED',
        `the network fee estimate of step 2 failed (${errorText(error)}); step 2 was not signed`,
      );
    }
    const gasLimit = gasLimitFor(estimate);
    const maxFee = maxNetworkFee(gasLimit, fees);
    const native = await chain.nativeBalance(wallet);
    if (native < maxFee) {
      throw hold(
        'INSUFFICIENT_GAS',
        `the Aster wallet ${wallet} holds ${formatUnits(native, NATIVE_DECIMALS)} ${network.nativeSymbol} on ` +
          `${network.label}, less than the network fee of up to ${formatUnits(maxFee, NATIVE_DECIMALS)} ` +
          `${network.nativeSymbol} step 2 needs; step 2 was not signed. Top the Aster wallet up with ` +
          `${network.nativeSymbol} and call the status tool again.`,
      );
    }
    // The reservation is journaled first (durable), then the record read again: still this owner's.
    const current = await load();
    if (!current || (current.step2 && current.step2.state !== 'reserved')) {
      throw hold('PLAN_CHANGED', 'the record changed before step 2 was signed; nothing was signed');
    }
    const reservation = { ...owner, chainId: network.chainId, wallet, nonce };
    reserved = {
      ...current,
      step2: { state: 'reserved', nonceReservation: reservation, reservedAt: new Date(now()).toISOString() },
    };
    save(reserved);
    const again = await load();
    if (!again || JSON.stringify(again.step2?.nonceReservation) !== JSON.stringify(reservation)) {
      throw hold(
        'PLAN_CHANGED',
        'the record changed after the nonce of step 2 was reserved; nothing was signed',
      );
    }
    const signed = await signer.signTransfer({
      wallet: 'aster',
      chainId: network.chainId,
      token: token.contract,
      to,
      amountUnits,
      nonce,
      gas: gasLimit,
      ...fees,
    });
    const problems = await checkSigned(signed, { network, token, to, amountUnits, nonce, wallet });
    if (problems.length > 0) {
      throw hold(
        'SIGNED_TX_MISMATCH',
        `the signed step 2 does not match (${problems.join(', ')}); it was discarded, never journaled or sent`,
      );
    }
    signedRecord = {
      ...again,
      step2: {
        state: 'signed',
        nonceReservation: reservation,
        tx: { raw: signed.raw, hash: signed.hash, signedAt: new Date(now()).toISOString() },
      },
    };
    let written;
    try {
      written = save(signedRecord);
    } catch (error) {
      signedRecord = null;
      throw hold(
        'JOURNAL_WRITE_FAILED',
        `step 2 could not be journaled (${errorText(error)}); it was discarded, never sent`,
      );
    }
    const back = await load();
    if (read() !== written || !back || back.step2?.tx?.hash !== signed.hash) {
      // Journaled, but not read back as written: never broadcast; the record stands as it is.
      return {
        state: 'unknown',
        hash: signed.hash,
        failure: {
          code: 'JOURNAL_VERIFY_FAILED',
          message: 'step 2 did not read back as it was written, so it was not broadcast',
        },
        broadcastAttempted: false,
      };
    }
    log(`step 2 of ${owner.planId ?? owner.withdrawalId} signed: ${signed.hash}`);
    let outcome;
    try {
      const acknowledged = await chain.broadcast(signed.raw);
      outcome =
        typeof acknowledged === 'string' && lower(acknowledged) === lower(signed.hash)
          ? { state: 'broadcast', broadcastAt: new Date(now()).toISOString() }
          : {
              state: 'unknown',
              failure: {
                code: 'BROADCAST_UNACKNOWLEDGED',
                message: `the node acknowledged the broadcast with ${acknowledged === undefined ? 'no result' : JSON.stringify(acknowledged)}`,
              },
            };
    } catch (error) {
      outcome = {
        state: 'unknown',
        failure: {
          code: 'BROADCAST_UNKNOWN',
          message: `the node answered: ${nodeText(error)}${isInsufficientFunds(error) ? ' (in plain words: the Aster wallet has too little native coin for the fee)' : ''}`,
        },
      };
    }
    // The outcome only over the exact signed record written here.
    if (read() === written) {
      try {
        save({ ...signedRecord, step2: { ...signedRecord.step2, ...outcome } });
      } catch (error) {
        log(
          `step 2 of ${owner.planId ?? owner.withdrawalId}: its outcome could not be journaled (${errorText(error)})`,
        );
        return {
          state: 'unknown',
          hash: signed.hash,
          failure: { code: 'JOURNAL_WRITE_FAILED', message: errorText(error) },
        };
      }
    }
    return { hash: signed.hash, ...outcome };
  } catch (error) {
    if (reserved && !signedRecord) {
      // No signed step 2 journaled: the reservation is cleared, only while it is still this one.
      try {
        const current = await load();
        if (
          current?.step2?.state === 'reserved' &&
          JSON.stringify(current.step2) === JSON.stringify(reserved.step2)
        ) {
          const copy = { ...current };
          delete copy.step2;
          save(copy);
        }
      } catch (clearError) {
        log(`step 2 reservation could not be cleared (${errorText(clearError)})`);
      }
    }
    throw error;
  } finally {
    release();
  }
}
