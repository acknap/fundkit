// The one confirmation card of a top-up: an MCP elicitation showing every plan field.
//
// The form has a single field a host can fill (`decision: "approve"`, the same shape legacy
// fundkit used, because T3 Code cancels forms with a required boolean it cannot fill). Only an
// accepted form with that decision approves; declining, cancelling, closing, a failed request or
// a host without elicitation support approves nothing.

import { hold } from './errors.mjs';

export const APPROVE_LABEL = 'Approve this exact transfer';

/** The card text: every plan field, the plan id, its hash and the expiry. Fixed English labels. */
export function cardText(plan) {
  return [
    `Confirm top-up ${plan.planId} (valid until ${plan.expiresAt})`,
    `From hot wallet: ${plan.hotWallet}`,
    `To: your ${plan.exchangeLabel} account (${plan.exchange})`,
    `Network: ${plan.network.label}, chain id ${plan.network.chainId}`,
    `Token: ${plan.token.symbol} contract ${plan.token.contract} (${plan.token.decimals} decimals)`,
    `Deposit address: ${plan.depositAddress.address}`,
    `  read from: ${plan.depositAddress.source}`,
    `  read at (UTC): ${plan.depositAddress.readAt}`,
    `  memo/tag: ${plan.depositAddress.memo ?? 'none'}`,
    `Amount: ${plan.amount} USDT (${plan.amountUnits} token units)`,
    `Hot-wallet USDT balance: ${plan.hotWalletBalance} USDT`,
    plan.depositMinimum.text,
    ...(plan.depositDust ? [plan.depositDust.text] : []),
    `Created: ${plan.createdAt}; expires: ${plan.expiresAt}`,
    `Plan hash: ${plan.hash}`,
    'One on-chain transfer only. The network fee is paid in the native coin from the hot wallet. ' +
      'Declining or closing this card sends nothing.',
  ].join('\n');
}

export function cardSchema() {
  return {
    type: 'object',
    properties: {
      decision: { type: 'string', title: APPROVE_LABEL, enum: ['approve'], enumNames: [APPROVE_LABEL] },
    },
    required: ['decision'],
  };
}

/** Whether the client can show the card at all. */
export function canElicit(server) {
  return Boolean(server.server.getClientCapabilities()?.elicitation);
}

/**
 * Show the card once. Resolves to 'approved', 'declined' or 'cancelled'; a host without
 * elicitation support is a hold (nothing shown, nothing sent).
 */
export async function askApproval(server, plan) {
  if (!canElicit(server)) {
    throw hold(
      'ELICITATION_UNSUPPORTED',
      'this MCP client cannot show a confirmation card (no elicitation support), so fundkit sends nothing',
    );
  }
  let answer;
  try {
    answer = await server.server.elicitInput({ message: cardText(plan), requestedSchema: cardSchema() });
  } catch {
    return 'cancelled';
  }
  if (answer?.action === 'accept' && answer.content?.decision === 'approve') return 'approved';
  return answer?.action === 'decline' ? 'declined' : 'cancelled';
}
