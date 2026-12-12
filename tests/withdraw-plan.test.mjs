// Phase C, decisions 3 and 6: the withdrawal plan (fields, canonical hash, 15-minute expiry) and its card text
// (the three summary lines, the unverified-fee line, the details and the closing sentence); the amount
// arithmetic is exact on decimal strings; askApproval shows the text it is given and the top-up card is unchanged.

import assert from 'node:assert/strict';
import test from 'node:test';
import { askApproval, cardText } from '../src/card.mjs';
import { NETWORKS } from '../src/networks.mjs';
import { planHash } from '../src/plan.mjs';
import { addDecimal, buildWithdrawalPlan, withdrawalCardText } from '../src/withdrawals/plan.mjs';

const HOT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const NOW = Date.parse('2026-12-12T10:00:00.000Z');

function plan(extra = {}) {
  return buildWithdrawalPlan({
    exchange: 'okx',
    exchangeLabel: 'OKX',
    context: { mode: 'acctLv-2', modeText: 'Futures mode' },
    source: { account: '6', label: 'Funding' },
    network: NETWORKS.arbitrum,
    config: {
      chain: 'USDT-Arbitrum One',
      fee: '0.1',
      feeField: 'fee',
      minimum: '0.1',
      minimumField: 'minWd',
      precision: 6,
      readAt: '2026-12-12T09:59:59.000Z',
    },
    feeMode: 'on_top',
    feeModeText: 'amt excludes the fee (OKX "Withdrawal fee is not included in withdrawal amount")',
    hotWallet: HOT,
    amount: '2.5',
    available: { amount: '37.11', field: 'funding availBal', readAt: '2026-12-12T09:59:59.500Z' },
    now: NOW,
    ...extra,
  });
}

test('the plan holds every field of decision 6, a canonical hash and a 15-minute expiry', () => {
  const p = plan();
  assert.match(p.withdrawalId, /^wd-[0-9a-f]{32}$/);
  assert.equal(p.createdAt, '2026-12-12T10:00:00.000Z');
  assert.equal(p.expiresAt, '2026-12-12T10:15:00.000Z');
  assert.equal(p.hash, planHash(p));
  assert.match(p.hash, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(
    {
      exchange: p.exchange,
      mode: p.mode,
      sourceAccount: p.sourceAccount,
      network: p.network,
      token: p.token,
      hotWallet: p.hotWallet,
      amount: p.amount,
      fee: p.fee,
      feeMode: p.feeMode,
      debit: p.debit,
      available: p.available,
      minimum: p.minimum,
      feeReadAt: p.feeReadAt,
    },
    {
      exchange: 'okx',
      mode: 'acctLv-2',
      sourceAccount: '6',
      network: { key: 'arbitrum', label: 'Arbitrum One', chainId: 42161, exchangeChain: 'USDT-Arbitrum One' },
      token: { symbol: 'USDT', contract: NETWORKS.arbitrum.usdt, decimals: 6 },
      hotWallet: HOT,
      amount: '2.5',
      fee: '0.1',
      feeMode: 'on_top',
      debit: '2.6',
      available: { amount: '37.11', field: 'funding availBal', readAt: '2026-12-12T09:59:59.500Z' },
      minimum: { value: '0.1', field: 'minWd' },
      feeReadAt: '2026-12-12T09:59:59.000Z',
    },
  );
  // Any change of a field changes the hash.
  assert.notEqual(planHash({ ...p, amount: '2.6' }), p.hash);
  assert.notEqual(planHash({ ...p, hotWallet: HOT.toLowerCase() }), p.hash);
});

test('the card of a fee-on-top exchange: the three summary lines, then the details', () => {
  const p = plan();
  const lines = withdrawalCardText(p).split('\n');
  assert.deepEqual(lines.slice(0, 3), [
    'Withdraw 2.5 USDT from your OKX Funding account to your hot wallet',
    'Network: Arbitrum One · to 0xf39Fd6…2266 (your hot wallet)',
    'OKX fee: 0.1 USDT on top (debits 2.6 USDT)',
  ]);
  const text = withdrawalCardText(p);
  for (const part of [HOT, 'chain id 42161', NETWORKS.arbitrum.usdt, p.withdrawalId, p.hash, p.expiresAt]) {
    assert.ok(text.includes(part), part);
  }
  assert.equal(lines.at(-1), 'One withdrawal only. Declining or closing this card sends nothing.');
  assert.equal(lines[3], '');
  assert.equal(lines[4], 'Details:');
});

test('the card of an unverified-fee exchange (Gate) names both possible arrivals', () => {
  const p = plan({
    exchange: 'gate',
    exchangeLabel: 'Gate',
    source: { account: 'spot', label: 'Spot' },
    network: NETWORKS.bsc,
    config: {
      chain: 'BSC',
      fee: '0.8',
      feeField: 'withdraw_fix_on_chains',
      minimum: '10',
      minimumField: 'withdraw_amount_mini',
      precision: 8,
      readAt: '2026-12-12T09:59:59.000Z',
    },
    feeMode: 'unverified',
    feeModeText: 'undocumented',
    amount: '10.000001',
  });
  assert.equal(p.debit, '10.800001');
  const lines = withdrawalCardText(p).split('\n');
  assert.deepEqual(lines.slice(0, 3), [
    'Withdraw 10.000001 USDT from your Gate Spot account to your hot wallet',
    'Network: BNB Smart Chain (BEP20) · to 0xf39Fd6…2266 (your hot wallet)',
    'Gate fee: 0.8 USDT; its documentation does not say whether it is added or taken from the amount, so ' +
      '10.000001 or 9.200001 USDT arrives',
  ]);
});

test('the card of a deducted-fee exchange (Binance, MEXC) shows the fee on top: amount + fee is sent', () => {
  for (const [exchange, exchangeLabel] of [
    ['binance', 'Binance'],
    ['mexc', 'MEXC'],
  ]) {
    const p = plan({
      exchange,
      exchangeLabel,
      source: { account: exchange === 'binance' ? 'MAIN' : 'SPOT', label: 'Spot' },
      network: NETWORKS.bsc,
      config: {
        chain: 'BSC',
        fee: '0.8',
        feeField: 'networkList withdrawFee',
        minimum: '10',
        minimumField: 'networkList withdrawMin',
        precision: 8,
        readAt: '2026-12-12T09:59:59.000Z',
      },
      feeMode: 'deducted',
      feeModeText: `${exchangeLabel} takes the fee from the amount sent`,
      amount: '10.000001',
    });
    assert.deepEqual([p.feeMode, p.debit], ['deducted', '10.800001']);
    const lines = withdrawalCardText(p).split('\n');
    assert.deepEqual(lines.slice(0, 3), [
      `Withdraw 10.000001 USDT from your ${exchangeLabel} Spot account to your hot wallet`,
      'Network: BNB Smart Chain (BEP20) · to 0xf39Fd6…2266 (your hot wallet)',
      `${exchangeLabel} fee: 0.8 USDT on top (debits 10.800001 USDT)`,
    ]);
    assert.equal(lines.at(-1), 'One withdrawal only. Declining or closing this card sends nothing.');
  }
});

test('decimal arithmetic is exact on strings', () => {
  assert.equal(addDecimal('0.1', '0.2'), '0.3');
  assert.equal(
    addDecimal('999999999999999999.999999999999999999', '0.000000000000000001'),
    '1000000000000000000',
  );
  assert.equal(addDecimal('2', '0'), '2');
  assert.equal(addDecimal('1.50', '0.50'), '2');
});

function fakeServer(answer) {
  const seen = [];
  return {
    seen,
    server: {
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: async (request, options) => {
        seen.push({ request, options });
        return answer;
      },
    },
  };
}

test('askApproval shows the text it is given; the top-up card text stays the default', async () => {
  const p = plan();
  const server = fakeServer({ action: 'accept', content: { decision: 'approve' } });
  const lines = [];
  const outcome = await askApproval(server, p, {
    now: NOW,
    text: withdrawalCardText(p),
    approveLabel: 'Approve this exact withdrawal',
    log: (line) => lines.push(line),
  });
  assert.equal(outcome, 'approved');
  assert.equal(server.seen[0].request.message, withdrawalCardText(p));
  assert.equal(
    server.seen[0].request.requestedSchema.properties.decision.title,
    'Approve this exact withdrawal',
  );
  assert.equal(server.seen[0].options.timeout, 15 * 60_000);
  assert.ok(lines.every((line) => line.includes(p.withdrawalId)));
  const declined = await askApproval(fakeServer({ action: 'decline' }), p, { now: NOW, text: 'x' });
  assert.equal(declined, 'declined');
  // A top-up plan without a text: the card shows cardText(plan) with the top-up label, as before.
  const topup = {
    planId: `tp-${'a'.repeat(32)}`,
    expiresAt: new Date(NOW + 60_000).toISOString(),
  };
  const topupServer = fakeServer({ action: 'cancel' });
  let shown;
  topupServer.server.elicitInput = async (request) => {
    shown = request;
    return { action: 'cancel' };
  };
  const fakeCardText = (value) => {
    try {
      return cardText(value);
    } catch {
      return null;
    }
  };
  assert.equal(await askApproval(topupServer, { ...topup, ...minimalTopup() }, { now: NOW }), 'dismissed');
  assert.equal(shown.message, fakeCardText({ ...topup, ...minimalTopup() }));
  assert.equal(shown.requestedSchema.properties.decision.title, 'Approve this exact transfer');
});

function minimalTopup() {
  return {
    hotWallet: HOT,
    exchange: 'okx',
    exchangeLabel: 'OKX',
    network: { key: 'bsc', label: 'BNB Smart Chain (BEP20)', chainId: 56 },
    token: { symbol: 'USDT', contract: NETWORKS.bsc.usdt, decimals: 18 },
    depositAddress: { address: HOT, memo: null, source: 's', readAt: 'r' },
    amount: '1',
    amountUnits: '1',
    hotWalletBalance: '1',
    depositMinimum: { text: 'm' },
    createdAt: 'c',
    hash: 'h',
  };
}
