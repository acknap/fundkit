// The one confirmation card of a top-up: an MCP elicitation showing every plan field.
//
// The form has a single field a host can fill (`decision: "approve"`, the same shape legacy
// fundkit used, because T3 Code cancels forms with a required boolean it cannot fill). Only an
// accepted form with that decision approves. An explicit decline or dismissal (cancel) is the
// owner's answer and final for the plan. A card that gets no answer before the plan expires, or
// a failed request (transport error), is no answer at all: nothing is sent and the plan stays
// confirmable until it expires. So is a card whose topup_confirm call the client cancelled (or
// timed out) before the answer: an approval that arrives after that signs nothing, because the
// assistant would never get the result. A host without elicitation support approves nothing.

import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { hold } from './errors.mjs';

export const APPROVE_LABEL = 'Approve this exact transfer';

/**
 * The card text: a short summary (spec v4, D-C3), an empty line, `Details:`, then every plan field,
 * the plan id, its hash and the expiry. Fixed English labels.
 */
export function cardText(plan) {
  return [...summaryLines(plan), '', 'Details:', detailsText(plan)].join('\n');
}

/**
 * D-C3: what is sent, where and at what fee, in three lines (two for a plan journaled before v3,
 * which has no hotWalletGas). Values as the plan holds them: exact decimal strings, no rounding.
 */
function summaryLines(plan) {
  if (plan.route?.kind === 'cctp') return cctpSummary(plan);
  if (plan.route?.kind === 'aster') return asterSummary(plan);
  const { address, memo } = plan.depositAddress;
  const memoPart = memo ? ` · memo ${memo}` : '';
  const lines = [
    `Send ${plan.amount} ${plan.token.symbol} to your ${plan.exchangeLabel} account`,
    `Network: ${plan.network.label} · deposit address ${address.slice(0, 8)}…${address.slice(-4)}${memoPart}`,
  ];
  if (plan.hotWalletGas) {
    const { symbol, balance, estimatedFee } = plan.hotWalletGas;
    lines.push(`Network fee up to ${estimatedFee} ${symbol} (hot wallet has ${balance} ${symbol})`);
  }
  if (plan.thenToTrading) {
    // Phase B, decision 7.
    lines.push(
      `Then: move the credited ${plan.token.symbol} to the ${plan.exchangeLabel} trading account (${plan.thenToTrading.account})`,
    );
  }
  return lines;
}

const short = (address) => `${address.slice(0, 8)}…${address.slice(-4)}`;

/**
 * Spec "Hyperliquid and Aster in fundkit" v2, decision 18 (d): one transaction, the amount, the maximum fee, the
 * Hyperliquid wallet as the recipient and the amount credited at most.
 */
function cctpSummary(plan) {
  const { route } = plan;
  const lines = [
    `Send ${plan.amount} USDC to your Hyperliquid account by Circle CCTP: one transaction on ${plan.network.label}`,
    `Recipient: your Hyperliquid wallet ${short(route.recipient)} (HyperCore perpetuals) · via CctpExtension ${short(route.contract)}`,
    `Circle fee up to ${route.maxFee} USDC: at most ${route.creditedAtMost} USDC is credited`,
  ];
  if (plan.hotWalletGas) {
    const { symbol, balance, estimatedFee } = plan.hotWalletGas;
    lines.push(`Network fee up to ${estimatedFee} ${symbol} (hot wallet has ${balance} ${symbol})`);
  }
  return lines;
}

/** Decision 10: both steps of an Aster top-up, both recipients and both network fees. */
function asterSummary(plan) {
  const { route } = plan;
  const hot = plan.hotWalletGas;
  const own = route.walletGas;
  return [
    `Send ${plan.amount} USDT to your Aster account in two transfers on ${plan.network.label}`,
    `Step 1: hot wallet → your Aster wallet ${short(route.wallet)} · network fee up to ${hot.estimatedFee} ${hot.symbol} ` +
      `(hot wallet has ${hot.balance} ${hot.symbol})`,
    `Step 2: Aster wallet → Aster vault ${short(route.vault)} · network fee up to ${own.estimatedFee} ${own.symbol} ` +
      `(Aster wallet has ${own.balance} ${own.symbol})`,
  ];
}

/** The route's own detail lines (absent for a plan of the eight exchanges). */
function routeLines(plan) {
  const { route } = plan;
  if (route?.kind === 'cctp') {
    return [
      `Route: Circle CCTP fast transfer, one transaction from the hot wallet to CctpExtension ${route.contract} ` +
        `(batchDepositForBurnWithAuth), burned on ${plan.network.label} and forwarded to HyperCore`,
      `HyperCore recipient: your Hyperliquid wallet ${route.recipient} (dex ${route.dex}, perpetuals)`,
      `Maximum Circle fee: ${route.maxFee} USDC (${route.maxFeeUnits} units; ${route.feeSource}, read ${route.feeReadAt})`,
      `Credited at most: ${route.creditedAtMost} USDC (the amount minus the maximum fee)`,
    ];
  }
  if (route?.kind === 'aster') {
    const own = route.walletGas;
    return [
      `Route: two transfers on ${plan.network.label}, the same amount each`,
      `  Step 1: from the hot wallet ${plan.hotWallet} to your Aster wallet ${route.wallet}`,
      `  Step 2: from your Aster wallet ${route.wallet} to the Aster vault ${route.vault}, signed only after step 1 is ` +
        'mined with success',
      `Aster wallet ${own.symbol} on ${chainName(plan.network.label)}: ${own.balance} ${own.symbol}; step 2 network fee up to ` +
        `${own.estimatedFee} ${own.symbol}`,
    ];
  }
  return [];
}

/** The card's closing sentence. */
function closing(plan) {
  if (plan.route?.kind === 'aster') {
    return (
      'Two on-chain transfers: this card approves both. Each network fee is paid in the native coin of the wallet that ' +
      'sends. Declining or closing this card sends nothing.'
    );
  }
  if (plan.route?.kind === 'cctp') {
    return (
      'One on-chain transaction only (Circle CCTP). The network fee is paid in the native coin from the hot wallet. ' +
      'Declining or closing this card sends nothing.'
    );
  }
  return (
    'One on-chain transfer only. The network fee is paid in the native coin from the hot wallet. ' +
    'Declining or closing this card sends nothing.'
  );
}

/** Every plan field, as the whole card showed it before D-C3; unchanged under `Details:`. */
function detailsText(plan) {
  const coin = plan.token.symbol;
  return [
    `Confirm top-up ${plan.planId} (valid until ${plan.expiresAt})`,
    `From hot wallet: ${plan.hotWallet}`,
    `To: your ${plan.exchangeLabel} account (${plan.exchange})`,
    `Network: ${plan.network.label}, chain id ${plan.network.chainId}`,
    `Token: ${plan.token.symbol} contract ${plan.token.contract} (${plan.token.decimals} decimals)`,
    ...(plan.tokenContractNote ? [plan.tokenContractNote] : []),
    `${plan.route ? 'Recipient' : 'Deposit address'}: ${plan.depositAddress.address}`,
    `  read from: ${plan.depositAddress.source}`,
    `  read at (UTC): ${plan.depositAddress.readAt}`,
    `  memo/tag: ${plan.depositAddress.memo ?? 'none'}`,
    `Amount: ${plan.amount} ${coin} (${plan.amountUnits} token units)`,
    // The balance on the plan's network only, never a total over networks (round 13).
    `Hot-wallet ${coin} balance on ${plan.network.label}: ${plan.hotWalletBalance} ${coin}`,
    // Spec v3, D-G1 (absent from a plan prepared before it).
    ...(plan.hotWalletGas ? [gasLine(plan)] : []),
    plan.depositMinimum.text,
    ...(plan.depositDust ? [plan.depositDust.text] : []),
    ...routeLines(plan),
    `Created: ${plan.createdAt}; expires: ${plan.expiresAt}`,
    `Plan hash: ${plan.hash}`,
    closing(plan),
  ].join('\n');
}

/** The chain's name without the token standard in parentheses ("BNB Smart Chain (BEP20)"). */
function chainName(label) {
  return label.replace(/\s*\([^)]*\)$/, '');
}

/** D-G1: "Hot-wallet BNB on BNB Smart Chain: <balance> BNB; network fee up to <estimatedFee> BNB". */
function gasLine(plan) {
  const { symbol, balance, estimatedFee } = plan.hotWalletGas;
  return (
    `Hot-wallet ${symbol} on ${chainName(plan.network.label)}: ${balance} ${symbol}; ` +
    `network fee up to ${estimatedFee} ${symbol}`
  );
}

export function cardSchema(label = APPROVE_LABEL) {
  return {
    type: 'object',
    properties: {
      decision: { type: 'string', title: label, enum: ['approve'], enumNames: [label] },
    },
    required: ['decision'],
  };
}

/** Whether the client can show the card at all. */
export function canElicit(server) {
  return Boolean(server.server.getClientCapabilities()?.elicitation);
}

/** D-C2: how the card log names a wait ended by the client cancelling topup_confirm. */
const CANCELLED = 'cancelled (the client cancelled the topup_confirm call)';

/** The shortest time a card stays open; otherwise it stays open for the plan's remaining life. */
const MIN_CARD_MS = 1000;

/**
 * Show the card once and wait for the owner until the plan expires (`now`: the server clock in
 * ms), never cut short by the MCP SDK's 60 s default request timeout. Resolves to 'approved',
 * 'declined', 'dismissed', or 'no-answer' (timeout, failed request, or `signal` aborted before the
 * answer: the client cancelled the topup_confirm call); a host without elicitation support is a
 * hold (nothing shown, nothing sent).
 *
 * Spec v3, D-C2: `log` gets one line when the card request is sent and one when the wait ends
 * (its outcome), each with the plan id and the time on `clock` (the server clock, ms). Neither
 * line holds anything but the plan id, the times and the outcome.
 *
 * Phase C: `text` and `approveLabel` show another kind of plan (a withdrawal, whose id is `withdrawalId`);
 * without them the card is the top-up card, unchanged.
 */
export async function askApproval(
  server,
  plan,
  { now = Date.now(), signal, log = () => {}, clock = Date.now, text, approveLabel } = {},
) {
  if (!canElicit(server)) {
    throw hold(
      'ELICITATION_UNSUPPORTED',
      'this MCP client cannot show a confirmation card (no elicitation support), so fundkit sends nothing',
    );
  }
  if (signal?.aborted) return 'no-answer';
  const timeout = Math.max(MIN_CARD_MS, Date.parse(plan.expiresAt) - now);
  const at = () => new Date(clock()).toISOString();
  const id = plan.planId ?? plan.withdrawalId;
  const ended = (result, outcome = result) => {
    log(`card for plan ${id}: wait ended at ${at()}: ${outcome}`);
    return result;
  };
  log(`card for plan ${id} sent at ${at()}; it stays open until ${plan.expiresAt}`);
  let answer;
  try {
    answer = await server.server.elicitInput(
      { message: text ?? cardText(plan), requestedSchema: cardSchema(approveLabel) },
      { timeout, ...(signal ? { signal } : {}) },
    );
  } catch (error) {
    if (signal?.aborted) return ended('no-answer', CANCELLED);
    const timedOut = error?.code === ErrorCode.RequestTimeout;
    return ended('no-answer', `no answer (${timedOut ? 'timed out' : 'request failed'})`);
  }
  // An answer that arrives once the call was cancelled is not acted on.
  if (signal?.aborted) return ended('no-answer', CANCELLED);
  if (answer?.action === 'accept' && answer.content?.decision === 'approve') return ended('approved');
  return ended(answer?.action === 'decline' ? 'declined' : 'dismissed');
}
