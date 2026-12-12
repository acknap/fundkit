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
  const { address, memo } = plan.depositAddress;
  const memoPart = memo ? ` · memo ${memo}` : '';
  const lines = [
    `Send ${plan.amount} USDT to your ${plan.exchangeLabel} account`,
    `Network: ${plan.network.label} · deposit address ${address.slice(0, 8)}…${address.slice(-4)}${memoPart}`,
  ];
  if (plan.hotWalletGas) {
    const { symbol, balance, estimatedFee } = plan.hotWalletGas;
    lines.push(`Network fee up to ${estimatedFee} ${symbol} (hot wallet has ${balance} ${symbol})`);
  }
  if (plan.thenToTrading) {
    // Phase B, decision 7.
    lines.push(
      `Then: move the credited USDT to the ${plan.exchangeLabel} trading account (${plan.thenToTrading.account})`,
    );
  }
  return lines;
}

/** Every plan field, as the whole card showed it before D-C3; unchanged under `Details:`. */
function detailsText(plan) {
  return [
    `Confirm top-up ${plan.planId} (valid until ${plan.expiresAt})`,
    `From hot wallet: ${plan.hotWallet}`,
    `To: your ${plan.exchangeLabel} account (${plan.exchange})`,
    `Network: ${plan.network.label}, chain id ${plan.network.chainId}`,
    `Token: ${plan.token.symbol} contract ${plan.token.contract} (${plan.token.decimals} decimals)`,
    ...(plan.tokenContractNote ? [plan.tokenContractNote] : []),
    `Deposit address: ${plan.depositAddress.address}`,
    `  read from: ${plan.depositAddress.source}`,
    `  read at (UTC): ${plan.depositAddress.readAt}`,
    `  memo/tag: ${plan.depositAddress.memo ?? 'none'}`,
    `Amount: ${plan.amount} USDT (${plan.amountUnits} token units)`,
    // The balance on the plan's network only, never a total over networks (round 13).
    `Hot-wallet USDT balance on ${plan.network.label}: ${plan.hotWalletBalance} USDT`,
    // Spec v3, D-G1 (absent from a plan prepared before it).
    ...(plan.hotWalletGas ? [gasLine(plan)] : []),
    plan.depositMinimum.text,
    ...(plan.depositDust ? [plan.depositDust.text] : []),
    `Created: ${plan.createdAt}; expires: ${plan.expiresAt}`,
    `Plan hash: ${plan.hash}`,
    'One on-chain transfer only. The network fee is paid in the native coin from the hot wallet. ' +
      'Declining or closing this card sends nothing.',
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
