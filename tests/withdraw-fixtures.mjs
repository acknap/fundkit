// Shared fixtures for the withdrawal tests (Phase C): an intact withdrawal record as withdraw_prepare journals
// it, built without the exchange adapters.

import { planHash } from '../src/plan.mjs';
import { NETWORKS } from '../src/networks.mjs';

export const HOT_WALLET = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

/** A plan as withdraw_prepare builds it (hash included), for `withdrawalId`. */
export function samplePlan(withdrawalId, extra = {}) {
  const network = NETWORKS.bsc;
  const now = Date.now();
  const plan = {
    withdrawalId,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 15 * 60_000).toISOString(),
    exchange: 'okx',
    exchangeLabel: 'OKX',
    mode: 'acctLv-2',
    modeText: 'Futures mode',
    sourceAccount: '6',
    sourceAccountLabel: 'Funding',
    network: { key: network.key, label: network.label, chainId: network.chainId, exchangeChain: 'USDT-BSC' },
    token: { symbol: 'USDT', contract: network.usdt, decimals: network.decimals },
    hotWallet: HOT_WALLET,
    amount: '10',
    fee: '0.5',
    feeMode: 'on_top',
    debit: '10.5',
    available: { amount: '100', field: 'funding availBal', readAt: new Date(now).toISOString() },
    minimum: { value: '1', field: 'minWd' },
    precision: 8,
    feeReadAt: new Date(now).toISOString(),
    ...extra,
  };
  plan.hash = planHash(plan);
  return plan;
}

/** A withdrawal journal record in `state` (default prepared). */
export function sampleRecord(
  withdrawalId,
  { state = 'prepared', plan = samplePlan(withdrawalId), ...extra } = {},
) {
  return {
    version: 1,
    kind: 'withdrawal',
    withdrawalId,
    exchange: plan.exchange,
    state,
    plan,
    createdAt: plan.createdAt,
    ...(state === 'prepared' || state === 'declined' || state === 'held'
      ? {}
      : { journaledAt: new Date().toISOString(), clientId: withdrawalId.slice(3) }),
    ...extra,
  };
}
