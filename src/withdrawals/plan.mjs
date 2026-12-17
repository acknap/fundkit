// A withdrawal plan (Phase C, decision 6): every field the owner approves, a canonical hash over them, a
// 15-minute expiry, and the text of its confirmation card.

import { formatUnits, subtractDecimal } from '../amount.mjs';
import { coinOf, tokenOf } from '../networks.mjs';
import { PLAN_TTL_MS, planHash } from '../plan.mjs';
import { newWithdrawalId } from './record.mjs';

/** `a` plus `b` for exact nonnegative decimal strings, as the shortest exact decimal string. */
export function addDecimal(a, b) {
  const [aWhole, aFraction = ''] = a.split('.');
  const [bWhole, bFraction = ''] = b.split('.');
  const scale = Math.max(aFraction.length, bFraction.length);
  const sum = BigInt(aWhole + aFraction.padEnd(scale, '0')) + BigInt(bWhole + bFraction.padEnd(scale, '0'));
  return formatUnits(sum, scale);
}

/**
 * The figure sent to the exchange as the withdrawal amount (decision 3): `amount + fee` (the plan's `debit`) when
 * the exchange takes the fee from the amount sent (fee mode 'deducted': Binance, MEXC), else `amount`. A record
 * journaled before the 'deducted' mode existed (Binance and MEXC plans with 'unverified') sends `amount` unchanged.
 */
export function amountSent(plan) {
  return plan.feeMode === 'deducted' ? plan.debit : plan.amount;
}

/**
 * The plan. `config` is the exchange's network configuration read for it ({chain, fee, feeField, minimum,
 * minimumField, precision, readAt}); `available` the source account's USDT ({amount, field, readAt}); `feeMode`
 * 'on_top' (the exchange documents or lets fundkit choose that the fee comes on top: fundkit sends `amount`),
 * 'deducted' (the exchange takes the fee from the amount sent, observed live: fundkit sends `amount + fee`) or
 * 'unverified' (neither documented nor observed: fundkit sends `amount`).
 */
export function buildWithdrawalPlan({
  withdrawalId = newWithdrawalId(),
  exchange,
  exchangeLabel,
  context,
  source,
  network,
  config,
  feeMode,
  feeModeText,
  hotWallet,
  amount,
  available,
  route = null,
  now,
}) {
  // Spec "Hyperliquid and Aster in fundkit" v2, decision 8: the token is the exchange's coin on the network (USDT, or
  // USDC for Hyperliquid); no field of a USDT plan changes.
  const token = tokenOf(network, coinOf(exchange));
  const plan = {
    withdrawalId,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PLAN_TTL_MS).toISOString(),
    exchange,
    exchangeLabel,
    mode: context.mode,
    modeText: context.modeText,
    sourceAccount: source.account,
    sourceAccountLabel: source.label,
    network: {
      key: network.key,
      label: network.label,
      chainId: network.chainId,
      exchangeChain: config.chain,
    },
    token: { symbol: token.symbol, contract: token.contract, decimals: token.decimals },
    hotWallet,
    amount,
    fee: config.fee,
    feeField: config.feeField,
    feeMode,
    feeModeText,
    // What the exchange debits when the fee comes on top, and the figure sent in fee mode 'deducted'; the available
    // USDT must cover it in every fee mode.
    debit: addDecimal(amount, config.fee),
    available,
    minimum: { value: config.minimum, field: config.minimumField },
    precision: config.precision,
    feeReadAt: config.readAt,
    // Decision 14: present only for an Aster plan ({kind: 'aster', wallet, walletGas}): step 1 pays the Aster wallet,
    // step 2 moves what arrived from it to the hot wallet. Part of the hash.
    ...(route ? { route } : {}),
  };
  plan.hash = planHash(plan);
  return plan;
}

/** Decision 6: the three summary lines of the card. */
function summaryLines(plan) {
  const { hotWallet: address } = plan;
  const label = plan.exchangeLabel;
  const coin = plan.token.symbol;
  const feeLine =
    plan.feeMode === 'on_top' || plan.feeMode === 'deducted'
      ? `${label} fee: ${plan.fee} ${coin} on top (debits ${plan.debit} ${coin})`
      : `${label} fee: ${plan.fee} ${coin}; its documentation does not say whether it is added or taken from the ` +
        `amount, so ${plan.amount} or ${subtractDecimal(plan.amount, plan.fee)} ${coin} arrives`;
  const lines = [
    `Withdraw ${plan.amount} ${coin} from your ${label} ${plan.sourceAccountLabel} account to your hot wallet`,
    `Network: ${plan.network.label} · to ${address.slice(0, 8)}…${address.slice(-4)} (your hot wallet)`,
    feeLine,
  ];
  if (plan.route?.kind === 'aster') {
    const { wallet, walletGas } = plan.route;
    lines.push(
      `Two steps: ${label} pays your Aster wallet ${wallet.slice(0, 8)}…${wallet.slice(-4)}, then the Aster wallet sends ` +
        `what arrived to the hot wallet (network fee up to ${walletGas.estimatedFee} ${walletGas.symbol}; the Aster ` +
        `wallet has ${walletGas.balance} ${walletGas.symbol})`,
    );
  }
  return lines;
}

function detailsLines(plan) {
  const coin = plan.token.symbol;
  return [
    `Confirm withdrawal ${plan.withdrawalId} (valid until ${plan.expiresAt})`,
    `From: your ${plan.exchangeLabel} ${plan.sourceAccountLabel} account (${plan.sourceAccount}; account mode ${plan.modeText})`,
    `To: your hot wallet ${plan.hotWallet}`,
    `Network: ${plan.network.label}, chain id ${plan.network.chainId} (${plan.exchangeLabel} chain ${plan.network.exchangeChain})`,
    `Token: ${plan.token.symbol} contract ${plan.token.contract} (${plan.token.decimals} decimals)`,
    `Amount: ${plan.amount} ${coin}`,
    `${plan.exchangeLabel} fee: ${plan.fee} ${coin} (${plan.feeField}, read ${plan.feeReadAt}); ${plan.feeModeText}`,
    `Available in the ${plan.sourceAccountLabel} account: ${plan.available.amount} ${coin} (${plan.available.field}, read ${plan.available.readAt})`,
    `Minimum withdrawal: ${plan.minimum.value} ${coin} (${plan.minimum.field})`,
    ...(plan.route?.kind === 'aster'
      ? [
          `Step 1: ${plan.exchangeLabel} withdraws to your Aster wallet ${plan.route.wallet}`,
          `Step 2: your Aster wallet ${plan.route.wallet} transfers the amount that arrived to the hot wallet ` +
            `${plan.hotWallet}, once step 1 is proved on chain (network fee up to ${plan.route.walletGas.estimatedFee} ` +
            `${plan.route.walletGas.symbol}, paid by the Aster wallet)`,
        ]
      : []),
    `Created: ${plan.createdAt}; expires: ${plan.expiresAt}`,
    `Plan hash: ${plan.hash}`,
    plan.route?.kind === 'aster'
      ? 'One withdrawal and then one transfer from the Aster wallet: this card approves both. Declining or closing this ' +
        'card sends nothing.'
      : 'One withdrawal only. Declining or closing this card sends nothing.',
  ];
}

/** The card text: the summary, an empty line, `Details:`, then every plan field, ending with the closing sentence. */
export function withdrawalCardText(plan) {
  return [...summaryLines(plan), '', 'Details:', ...detailsLines(plan)].join('\n');
}

export const WITHDRAW_APPROVE_LABEL = 'Approve this exact withdrawal';
