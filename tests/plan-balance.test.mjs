// Round 13 (live check), item 3: the plan's hot-wallet balance is the USDT balance on the plan's
// network only. The card said "Hot-wallet USDT balance: 5 USDT" and the owner read it as the total
// over every network. The plan now names the network the balance was read on
// (`hotWalletBalanceNetwork`, a network key), and the card line names it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardText } from '../src/card.mjs';
import { NETWORKS } from '../src/networks.mjs';
import { buildPlan, planHash } from '../src/plan.mjs';

function plan(network) {
  return buildPlan({
    exchange: 'bybit',
    exchangeLabel: 'Bybit',
    network,
    hotWallet: `0x${'11'.repeat(20)}`,
    deposit: { address: `0x${'22'.repeat(20)}`, source: 'test', readAt: '2026-12-01T00:00:00.000Z' },
    amount: '2',
    amountUnits: 2n * 10n ** BigInt(network.decimals),
    balance: '5',
    minimum: { known: false, field: 'test' },
    now: Date.parse('2026-12-01T00:00:00.000Z'),
  });
}

test('plan: hotWalletBalanceNetwork names the network the balance was read on, and is covered by the plan hash', () => {
  for (const network of [NETWORKS.bsc, NETWORKS.arbitrum]) {
    const built = plan(network);
    assert.equal(built.hotWalletBalance, '5');
    assert.equal(built.hotWalletBalanceNetwork, network.key);
    assert.equal(built.hash, planHash(built));
    assert.notEqual(planHash({ ...built, hotWalletBalanceNetwork: 'other' }), built.hash);
  }
});

test('card: the hot-wallet balance line names the network, never a bare total', () => {
  const bsc = cardText(plan(NETWORKS.bsc));
  assert.match(bsc, /^Hot-wallet USDT balance on BNB Smart Chain \(BEP20\): 5 USDT$/m);
  assert.doesNotMatch(bsc, /^Hot-wallet USDT balance: /m);
  const arbitrum = cardText(plan(NETWORKS.arbitrum));
  assert.match(arbitrum, /^Hot-wallet USDT balance on Arbitrum One: 5 USDT$/m);
});
