// The four proofs of a Hyperliquid CCTP top-up (spec "Hyperliquid and Aster in fundkit" v2, decision 18 (g), (h)):
// `credited` only when all four agree, otherwise `pending` or `unknown` with what each source reports, and `failed`
// only for a reverted Arbitrum receipt that Circle lists no message for. fundkit never relays a CCTP message.
//
// 1. The Arbitrum receipt of the deposit shows success.
// 2. Circle (GET /v2/messages/3?transactionHash=) reports status `complete` and forwardState `COMPLETE` with a
//    forwardTxHash, for a message that is this deposit (destination 19, CctpForwarder, the recipient's hookData, and
//    the plan's amount when known).
// 3. The HyperEVM receipt of forwardTxHash shows success, a MintAndForward event of CctpForwarder whose recipient is the
//    Hyperliquid wallet and whose destination is 0, and a MessageReceived nonce equal to Circle's eventNonce.
// 4. userNonFundingLedgerUpdates of the wallet lists one `send` from CoreDepositWallet to the wallet with the minted
//    amount, from 5 s before to 120 s after the HyperEVM block time, that no other top-up record has claimed.
//
// Event shapes observed on 2026-12-13 (HyperEVM transaction 0x51005f1973a39e74d66ceaeead425b38ec64757f84a544aa1c2c0f9275869f99):
// MintAndForward(address indexed forwardRecipient, address indexed forwardingAddress, address indexed token, uint32
// destinationId, uint256 amount) and MessageTransmitterV2's MessageReceived(address indexed caller, uint32
// sourceDomain, bytes32 indexed nonce, bytes32 sender, uint32 indexed finalityThresholdExecuted, bytes messageBody).

import { decodeAbiParameters, getAddress } from 'viem';
import { compareDecimal, formatUnits, subtractDecimal } from './amount.mjs';
import {
  addressWord,
  CCTP_EXTENSION,
  CCTP_FORWARDER,
  CORE_DEPOSIT_WALLET,
  forwardHookData,
  HYPEREVM_DOMAIN,
} from './cctp.mjs';
import { DECIMAL } from './venues/common.mjs';

export const MINT_AND_FORWARD_TOPIC = '0x7c77c294abdf00fb72b21272f440e7f664b15929dfe5e3689c33fb1456be0583';
export const MESSAGE_RECEIVED_TOPIC = '0xff48c13eda96b1cceacc6b9edeedc9e9db9d6226afbc30146b720c19d3addb1c';
export const WINDOW_BEFORE_MS = 5_000;
export const WINDOW_AFTER_MS = 120_000;

const HASH = /^0x[0-9a-fA-F]{64}$/;
const lower = (value) => (typeof value === 'string' ? value.toLowerCase() : null);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The 20-byte address of a 32-byte topic, or null. */
function topicAddress(topic) {
  return typeof topic === 'string' && /^0x0{24}[0-9a-fA-F]{40}$/.test(topic)
    ? getAddress(`0x${topic.slice(26)}`)
    : null;
}

/** Proof 2's own check: the Circle message is this deposit (destination, forwarder, hookData, amount). */
function messageProblem(message, recipient, amountUnits) {
  const decoded = message.decodedMessage;
  const body = decoded?.decodedMessageBody;
  if (!isObject(decoded) || !isObject(body)) return 'Circle gives no decoded message';
  if (String(decoded.destinationDomain) !== String(HYPEREVM_DOMAIN)) {
    return 'the Circle message is not for HyperEVM (domain 19)';
  }
  if (lower(body.mintRecipient) !== lower(CCTP_FORWARDER)) {
    return 'the Circle message does not mint to CctpForwarder';
  }
  if (lower(body.messageSender) !== lower(CCTP_EXTENSION)) {
    return 'the Circle message was not sent by CctpExtension';
  }
  if (lower(body.hookData) !== lower(forwardHookData(recipient))) {
    return "the Circle message's hookData does not forward to this Hyperliquid wallet's perpetuals";
  }
  if (amountUnits !== undefined && String(body.amount) !== String(amountUnits)) {
    return `the Circle message burns ${JSON.stringify(body.amount ?? null)} units, not the plan's ${amountUnits}`;
  }
  return null;
}

/**
 * Decision 18 (g): every proof of the deposit `hash` to `recipient`. Sources: `arbitrum` and `hyperEvm` (src/chain.mjs
 * chains: receipt, transaction, block), `circle` (src/circle.mjs), `ledger(user, startTime, endTime)` (the Hyperliquid
 * ledger rows). `amountUnits`: the plan's amount (checked against Circle's message when given); `claimed`: ledger
 * hashes other top-up records hold (lower case); `ownClaim`: the ledger hash this record already holds, if any.
 * Returns {state, proofs, circle?, credit?, reason}; never throws for a source's answer (a failed read is in `unread`).
 */
export async function proveCredit({
  hash,
  recipient,
  amountUnits,
  arbitrum,
  hyperEvm,
  circle,
  ledger,
  claimed = new Set(),
  ownClaim = null,
}) {
  const proofs = { arbitrum: null, circle: null, hyperEvm: null, ledger: null };
  const result = (state, reason, extra = {}) => ({ state, reason, proofs, ...extra });
  const unread = (part, error) => ({
    part,
    error: typeof error?.code === 'string' ? error.code : 'READ_FAILED',
    message: String(error?.message ?? error),
  });

  // 1. The Arbitrum receipt.
  let receipt;
  try {
    receipt = await arbitrum.receipt(hash);
  } catch (error) {
    return result('unknown', 'the Arbitrum receipt could not be read', { unread: unread('arbitrum', error) });
  }
  let listed;
  try {
    listed = await circle.messages(hash);
  } catch (error) {
    return result('unknown', 'the Circle API could not be read', {
      unread: unread('circle', error),
      arbitrumStatus: receipt?.status ?? null,
    });
  }
  const messages = listed.listed ? listed.messages : [];
  if (receipt?.status === 'reverted') {
    proofs.arbitrum = 'reverted';
    if (messages.length === 0) {
      return result(
        'failed',
        'the Arbitrum receipt reports the deposit reverted, and Circle lists no message for it',
      );
    }
    return result(
      'unknown',
      'the Arbitrum receipt reports the deposit reverted, but Circle lists a message for it',
    );
  }
  if (!receipt) {
    proofs.arbitrum = 'no receipt';
    let transaction = null;
    try {
      transaction = await arbitrum.transaction(hash);
    } catch {
      transaction = null;
    }
    const inPool = transaction && (transaction.blockNumber === null || transaction.blockNumber === undefined);
    return result(
      inPool ? 'pending' : 'unknown',
      inPool
        ? "the deposit is in the node's pool, not mined yet"
        : 'this Arbitrum node shows no receipt for the deposit',
    );
  }
  if (receipt.status !== 'success') {
    proofs.arbitrum = 'no recognisable status';
    return result('unknown', 'the Arbitrum receipt has no recognisable status');
  }
  proofs.arbitrum = 'success';

  // 2. Circle.
  if (!listed.listed || messages.length === 0) {
    proofs.circle = listed.listed ? 'no message yet' : 'not indexed yet (HTTP 404)';
    return result('pending', 'Circle lists no message for this deposit yet');
  }
  if (messages.length !== 1) {
    proofs.circle = `${messages.length} messages`;
    return result('unknown', `Circle lists ${messages.length} messages for this transaction, not one`);
  }
  const [message] = messages;
  const reported = {
    status: message?.status ?? null,
    delayReason: message?.delayReason ?? null,
    forwardState: message?.forwardState ?? null,
    forwardTxHash: message?.forwardTxHash ?? null,
    eventNonce: message?.eventNonce ?? null,
  };
  const problem = messageProblem(message ?? {}, recipient, amountUnits);
  if (problem) {
    proofs.circle = 'disagrees';
    return result('unknown', problem, { circle: reported });
  }
  if (reported.status !== 'complete') {
    proofs.circle = `status ${JSON.stringify(reported.status)}`;
    return result(
      reported.status === 'pending_confirmations' ? 'pending' : 'unknown',
      `Circle reports status ${JSON.stringify(reported.status)}`,
      { circle: reported },
    );
  }
  if (reported.forwardState !== 'COMPLETE') {
    proofs.circle = `forwardState ${JSON.stringify(reported.forwardState)}`;
    const waiting = reported.forwardState === 'PENDING' || reported.forwardState === null;
    return result(
      waiting ? 'pending' : 'unknown',
      `Circle reports forwardState ${JSON.stringify(reported.forwardState)}`,
      { circle: reported },
    );
  }
  if (
    typeof reported.forwardTxHash !== 'string' ||
    !HASH.test(reported.forwardTxHash) ||
    typeof reported.eventNonce !== 'string' ||
    !HASH.test(reported.eventNonce)
  ) {
    proofs.circle = 'no forwardTxHash or eventNonce';
    return result(
      'unknown',
      'Circle reports the forward complete without a forwardTxHash and an eventNonce',
      { circle: reported },
    );
  }
  proofs.circle = 'complete';

  // 3. HyperEVM.
  let mint;
  try {
    mint = await hyperEvm.receipt(reported.forwardTxHash);
  } catch (error) {
    return result('unknown', 'the HyperEVM receipt could not be read', {
      circle: reported,
      unread: unread('hyperevm', error),
    });
  }
  if (!mint) {
    proofs.hyperEvm = 'no receipt yet';
    return result('pending', 'the HyperEVM mint transaction shows no receipt yet', { circle: reported });
  }
  if (mint.status !== 'success') {
    proofs.hyperEvm = 'not success';
    return result('unknown', 'the HyperEVM mint transaction did not succeed', { circle: reported });
  }
  const logs = Array.isArray(mint.logs) ? mint.logs : [];
  const forwards = logs.filter(
    (log) =>
      lower(log?.address) === lower(CCTP_FORWARDER) && lower(log?.topics?.[0]) === MINT_AND_FORWARD_TOPIC,
  );
  if (forwards.length !== 1) {
    proofs.hyperEvm = `${forwards.length} MintAndForward events`;
    return result(
      'unknown',
      `the HyperEVM mint transaction holds ${forwards.length} MintAndForward events of CctpForwarder, not one`,
      { circle: reported },
    );
  }
  const [forward] = forwards;
  if (lower(topicAddress(forward.topics[1])) !== lower(recipient)) {
    proofs.hyperEvm = 'wrong recipient';
    return result('unknown', 'the MintAndForward recipient is not the Hyperliquid wallet', {
      circle: reported,
    });
  }
  let destinationId;
  let mintedUnits;
  try {
    [destinationId, mintedUnits] = decodeAbiParameters(
      [{ type: 'uint32' }, { type: 'uint256' }],
      forward.data,
    );
  } catch {
    proofs.hyperEvm = 'unreadable MintAndForward';
    return result('unknown', 'the MintAndForward event data does not decode', { circle: reported });
  }
  if (destinationId !== 0) {
    proofs.hyperEvm = 'wrong destination';
    return result('unknown', `the MintAndForward destination is ${destinationId}, not 0 (perpetuals)`, {
      circle: reported,
    });
  }
  const received = logs.filter((log) => lower(log?.topics?.[0]) === MESSAGE_RECEIVED_TOPIC);
  if (received.length !== 1 || lower(received[0].topics?.[2]) !== lower(reported.eventNonce)) {
    proofs.hyperEvm = 'nonce mismatch';
    return result('unknown', "the HyperEVM MessageReceived nonce is not Circle's eventNonce", {
      circle: reported,
    });
  }
  let block;
  try {
    block = await hyperEvm.block(mint.blockNumber);
  } catch (error) {
    return result('unknown', 'the HyperEVM block could not be read', {
      circle: reported,
      unread: unread('hyperevm', error),
    });
  }
  const blockMs = Number(block.timestamp) * 1000;
  proofs.hyperEvm = 'success';
  const minted = formatUnits(mintedUnits, 6);

  // 4. The Hyperliquid ledger.
  let rows;
  try {
    rows = await ledger(recipient, blockMs - WINDOW_BEFORE_MS - 60_000, blockMs + WINDOW_AFTER_MS + 60_000);
  } catch (error) {
    return result('unknown', 'the Hyperliquid ledger could not be read', {
      circle: reported,
      unread: unread('ledger', error),
    });
  }
  const sends = rows.filter((row) => {
    const delta = row?.delta;
    return (
      isObject(delta) &&
      delta.type === 'send' &&
      lower(delta.user) === lower(CORE_DEPOSIT_WALLET) &&
      lower(delta.destination) === lower(recipient) &&
      typeof delta.amount === 'string' &&
      DECIMAL.test(delta.amount) &&
      compareDecimal(delta.amount, minted) === 0 &&
      typeof row.hash === 'string'
    );
  });
  const inWindow = sends.filter(
    (row) =>
      Number.isSafeInteger(row.time) &&
      row.time >= blockMs - WINDOW_BEFORE_MS &&
      row.time <= blockMs + WINDOW_AFTER_MS,
  );
  const free = inWindow.filter((row) => lower(row.hash) === lower(ownClaim) || !claimed.has(lower(row.hash)));
  if (free.length === 1) {
    proofs.ledger = 'credited';
    const [row] = free;
    const sent = amountUnits === undefined ? null : formatUnits(BigInt(amountUnits), 6);
    return result('credited', 'all four proofs agree', {
      circle: reported,
      credit: {
        amount: row.delta.amount,
        fee: sent === null ? null : subtractDecimal(sent, row.delta.amount),
        ledgerHash: row.hash,
        ledgerTime: row.time,
        mintTxHash: reported.forwardTxHash,
        mintedUnits: mintedUnits.toString(),
        hyperEvmBlockTime: blockMs,
      },
    });
  }
  if (free.length > 1) {
    proofs.ledger = `${free.length} matching entries`;
    return result(
      'unknown',
      `the Hyperliquid ledger lists ${free.length} matching send entries in the window, not one`,
      { circle: reported },
    );
  }
  if (inWindow.length > 0) {
    proofs.ledger = 'claimed';
    return result(
      'unknown',
      'the matching Hyperliquid ledger entry is already claimed by another top-up record',
      { circle: reported },
    );
  }
  if (sends.length > 0) {
    proofs.ledger = 'outside the time window';
    return result(
      'unknown',
      'a matching Hyperliquid ledger entry lies outside 5 s before to 120 s after the HyperEVM block',
      { circle: reported },
    );
  }
  proofs.ledger = 'not listed yet';
  return result(
    'pending',
    `the Hyperliquid ledger lists no send of ${minted} USDC from CoreDepositWallet yet`,
    { circle: reported },
  );
}

/** The 32-byte forwarder word, for tests and the live script. */
export const FORWARDER_WORD = addressWord(CCTP_FORWARDER);
