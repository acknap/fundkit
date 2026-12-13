// A top-up plan: every field the owner approves, a canonical hash over them, and its expiry.

import crypto from 'node:crypto';

export const PLAN_TTL_MS = 15 * 60_000;
export const MINIMUM_UNKNOWN = 'Destination deposit minimum unknown.';
const PLAN_ID = /^tp-[0-9a-f]{32}$/;

export const isPlanId = (id) => typeof id === 'string' && PLAN_ID.test(id);

/** JSON with object keys sorted at every level, so equal plans always hash equally. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** sha256 over the canonical JSON of every plan field except `hash` itself. */
export function planHash(plan) {
  const fields = { ...plan };
  delete fields.hash;
  return `sha256:${crypto.createHash('sha256').update(canonicalJson(fields)).digest('hex')}`;
}

/**
 * The minimum as the plan records it. A published minimum of zero ("0", "0.00") is no minimum above
 * zero, and is shown so (follow-ups, decision 11).
 */
export function planMinimum(minimum, coin = 'USDT') {
  if (!minimum.known) return { known: false, value: null, field: minimum.field, text: MINIMUM_UNKNOWN };
  const zero = /^0+(?:\.0+)?$/.test(minimum.value);
  return {
    known: true,
    value: minimum.value,
    field: minimum.field,
    text: zero
      ? `Destination deposit minimum: no minimum above zero published (${minimum.field}: ${minimum.value}).`
      : `Destination deposit minimum: ${minimum.value} ${coin} (${minimum.field}).`,
  };
}

/** The dust threshold as the plan records it, or null. */
export function planDust(dust, coin = 'USDT') {
  if (!dust) return null;
  return {
    value: dust.value,
    field: dust.field,
    text:
      `Destination dust threshold: ${dust.value} ${coin} (${dust.field}; meaning undocumented, not the ` +
      'minimum). fundkit sends only amounts above it.',
  };
}

export function buildPlan({
  exchange,
  exchangeLabel,
  network,
  hotWallet,
  deposit,
  amount,
  amountUnits,
  balance,
  gas,
  minimum,
  dust = null,
  tokenContractNote = null,
  thenToTrading = null,
  token = null,
  route = null,
  now,
}) {
  // Spec "Hyperliquid and Aster in fundkit" v2, decision 8: the plan's coin is its `token` object (USDT unless given);
  // no field of a USDT plan changes.
  const coin = token ?? { symbol: 'USDT', contract: network.usdt, decimals: network.decimals };
  const plan = {
    planId: `tp-${crypto.randomBytes(16).toString('hex')}`,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PLAN_TTL_MS).toISOString(),
    hotWallet,
    exchange,
    exchangeLabel,
    network: { key: network.key, label: network.label, chainId: network.chainId },
    token: { symbol: coin.symbol, contract: coin.contract, decimals: coin.decimals },
    depositAddress: { address: deposit.address, memo: null, source: deposit.source, readAt: deposit.readAt },
    amount,
    amountUnits: amountUnits.toString(),
    // The token balance on this plan's network only (round 13: the card line names it).
    hotWalletBalance: balance,
    hotWalletBalanceNetwork: network.key,
    // Spec v3, D-G1: the native coin for the network fee on this plan's network
    // ({symbol, balance, estimatedFee, enough}; decimal strings in the native coin).
    hotWalletGas: gas,
    depositMinimum: planMinimum(minimum, coin.symbol),
    depositDust: planDust(dust, coin.symbol),
    // Slice 2, decision 5: only for an exchange that publishes no USDT contract for the network
    // (absent otherwise, so Binance and Bybit plans are unchanged).
    ...(tokenContractNote ? { tokenContractNote } : {}),
    // Phase B, decision 7: present only when the owner asked to move the credited USDT to the trading
    // account afterwards ({account, mode, depositAccount, depositCreditsTrading}); part of the hash.
    ...(thenToTrading ? { thenToTrading } : {}),
    // Spec "Hyperliquid and Aster in fundkit" v2, decisions 10 and 18: present only for a Hyperliquid plan (one CCTP
    // deposit: {kind: 'cctp', ...}) or an Aster plan (two transfers: {kind: 'aster', ...}); part of the hash.
    ...(route ? { route } : {}),
  };
  plan.hash = planHash(plan);
  return plan;
}

export function isExpired(plan, now) {
  return now >= Date.parse(plan.expiresAt);
}
