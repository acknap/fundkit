// Spec "Hyperliquid and Aster in fundkit" v2, decisions 11, 14 and 23, criterion 11: the Aster withdrawal in two steps
// with a faked Aster (the pinned ccxt client on a local transport) and anvil, over MCP with the real signer process.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { erc20Abi } from 'viem';
import { NETWORKS } from '../src/networks.mjs';
import { ASTER_TEST_ADDRESS, body, TEST_KEY_ADDRESS } from './helpers.mjs';
import { lostAnswer } from './wired-wallet.mjs';
import { walletWorld } from './wallet-world.mjs';

/** anvil's default account 9: stands for Aster's own payout wallet. */
const ASTER_PAYER = '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720';

function chainRow(chainId) {
  return {
    chainId,
    spotMaxWithdrawAmount: '500',
    perpMaxWithdrawAmount: '300',
    chainLimit: '800',
    withdrawFee: '0.5',
  };
}

function asterRoutes(state, journalOf) {
  return {
    'POST /fapi/v3/aster/user-withdraw-info': () => {
      state.infoReads += 1;
      return {
        userDailyLimit: '10000',
        userRemainingDailyLimit: state.dailyLimit,
        totalDailyLimit: '1000000',
        totalRemainingDailyLimit: '980000',
        balances: {
          USDT: {
            currency: 'USDT',
            perpTotalWithdrawAmount: '300',
            chainBalances: { 56: chainRow(56), 42161: chainRow(42161) },
          },
        },
      };
    },
    'GET /fapi/v3/balance': [{ asset: 'USDT', balance: '300', maxWithdrawAmount: '300' }],
    'POST /fapi/v3/aster/user-withdraw': (request) => {
      state.posts.push({ request, journaled: journalOf() });
      return state.withdraw(request);
    },
    'POST /fapi/v3/aster/deposit-withdraw-history': () => state.history,
  };
}

/** Aster pays `units` of USDT to the Aster wallet on chain `key` (step 1 as Aster sends it); resolves to its hash. */
async function asterPays(world, key, units) {
  const { anvil, usdt, network } = world.chains[key];
  await usdt.mint(ASTER_PAYER, units);
  const hash = await anvil.client.writeContract({
    account: ASTER_PAYER,
    chain: null,
    address: network.usdt,
    abi: erc20Abi,
    functionName: 'transfer',
    args: [ASTER_TEST_ADDRESS, units],
  });
  await anvil.client.waitForTransactionReceipt({ hash });
  return hash;
}

async function setup(t, options = {}) {
  const state = {
    infoReads: 0,
    posts: [],
    history: [],
    withdraw: () => ({ withdrawId: '1014729574755487744', hash: `0x${'a6'.repeat(32)}` }),
  };
  let stateDir = null;
  const journalOf = () =>
    fs
      .readdirSync(path.join(stateDir, 'withdrawals'))
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(fs.readFileSync(path.join(stateDir, 'withdrawals', name), 'utf8')));
  const world = await walletWorld(t, { asterRoutes: asterRoutes(state, () => journalOf()), ...options });
  stateDir = world.stateDir;
  return { world, state };
}

const withdrawalRecord = (world, id) =>
  JSON.parse(fs.readFileSync(path.join(world.stateDir, 'withdrawals', `${id}.json`), 'utf8'));

test('decision 23: the fee and the limits are read before the card and shown; journaled before the one POST to the Aster wallet', async (t) => {
  const { world, state } = await setup(t);
  const session = await world.open();
  const planned = body(
    await session.call('withdraw_prepare', { exchange: 'aster', amount: '10', network: 'arbitrum' }),
  );
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  assert.equal(state.infoReads, 1, 'user-withdraw-info read before the card');
  const { plan } = planned;
  assert.equal(plan.fee, '0.5');
  assert.equal(plan.feeField, 'user-withdraw-info balances.USDT.chainBalances.42161.withdrawFee');
  assert.equal(plan.feeMode, 'unverified');
  assert.deepEqual(
    { kind: plan.route.kind, wallet: plan.route.wallet },
    { kind: 'aster', wallet: ASTER_TEST_ADDRESS },
  );
  assert.equal(plan.hotWallet, TEST_KEY_ADDRESS);
  const sent = body(await session.call('withdraw_confirm', { withdrawalId: planned.withdrawalId }));
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  assert.equal(sent.exchangeId, '1014729574755487744');
  assert.equal(sent.txHash, undefined, "Aster's hash is a digest, never a transaction hash");
  const [card] = session.cards;
  assert.match(card.message, /Aster fee: 0\.5 USDT/);
  assert.match(card.message, /Two steps: Aster pays your Aster wallet/);
  assert.match(card.message, /network fee up to [0-9.]+ ETH/);
  // One POST, after the record was journaled; its receiver is the Aster wallet.
  assert.equal(state.posts.length, 1);
  const [{ request, journaled }] = state.posts;
  assert.equal(journaled[0].state, 'journaled');
  const params = Object.fromEntries(new URLSearchParams(request.rawBody));
  assert.deepEqual(
    {
      chainId: params.chainId,
      asset: params.asset,
      amount: params.amount,
      fee: params.fee,
      receiver: params.receiver,
    },
    { chainId: '42161', asset: 'USDT', amount: '10', fee: '0.5', receiver: ASTER_TEST_ADDRESS },
  );
  // A limit below the amount and the fee holds before the card (here the remaining daily limit).
  state.dailyLimit = '50';
  const over = body(
    await session.call('withdraw_prepare', { exchange: 'aster', amount: '60', network: 'arbitrum' }),
  );
  assert.equal(over.error, 'WITHDRAW_LIMIT', JSON.stringify(over));
});

test('decision 14: withdraw_status proves the arrival in the Aster wallet, sends step 2 once, and is arrived only on its receipt', async (t) => {
  const { world, state } = await setup(t, { arbitrumFault: null });
  const session = await world.open();
  const planned = body(
    await session.call('withdraw_prepare', { exchange: 'aster', amount: '10', network: 'arbitrum' }),
  );
  body(await session.call('withdraw_confirm', { withdrawalId: planned.withdrawalId }));
  const status = async () =>
    body(await session.call('withdraw_status', { withdrawalId: planned.withdrawalId }));
  // Processing at Aster: pending, nothing on chain.
  state.history = [
    {
      id: '1014729574755487744',
      type: 'WITHDRAW',
      asset: 'USDT',
      amount: '10',
      state: 'PROCESSING',
      txHash: '',
      time: Date.now(),
      chainId: 42161,
    },
  ];
  assert.equal((await status()).status, 'pending');
  assert.equal(
    await world.chains.arbitrum.anvil.client.getTransactionCount({ address: ASTER_TEST_ADDRESS }),
    0,
  );
  // Done at Aster: 9.5 arrived in the Aster wallet (the fee taken from the amount); step 2 sends what arrived.
  const step1 = await asterPays(world, 'arbitrum', 9_500_000n);
  state.history = [{ ...state.history[0], state: 'SUCCESS', txHash: step1 }];
  world.proxy.fault = 'receiptWithheld';
  let answer = await status();
  assert.equal(answer.status, 'pending', JSON.stringify(answer));
  assert.equal(answer.step2, undefined, 'no step 2 before the arrival is proved');
  world.proxy.fault = null;
  answer = await status();
  assert.equal(answer.status, 'pending', JSON.stringify(answer));
  assert.ok(answer.step2?.txHash, JSON.stringify(answer));
  assert.match(answer.note, /step 2 to the hot wallet was sent/);
  const record = withdrawalRecord(world, planned.withdrawalId);
  assert.equal(record.outcome.step1.arrivedUnits, '9500000');
  assert.equal(record.step2.state, 'broadcast');
  // Its receipt hidden: still pending; then arrived, with the amount from the chain.
  world.proxy.fault = 'receiptWithheld';
  assert.equal((await status()).status, 'pending');
  world.proxy.fault = null;
  answer = await status();
  assert.equal(answer.status, 'arrived', JSON.stringify(answer));
  assert.equal(answer.arrivedAmount, '9.5');
  assert.equal(answer.txHash, answer.step2.txHash);
  assert.equal(await world.chains.arbitrum.usdt.balanceOf(ASTER_TEST_ADDRESS), 0n);
  assert.equal(
    await world.chains.arbitrum.anvil.client.getTransactionCount({ address: ASTER_TEST_ADDRESS }),
    1,
  );
  assert.equal((await status()).status, 'arrived');
  assert.equal(state.posts.length, 1);
});

test('decision 14: after a restart, step 2 is performed exactly once; a lost POST answer is found by a history match', async (t) => {
  const { world, state } = await setup(t);
  state.withdraw = lostAnswer;
  const first = await world.open();
  const planned = body(
    await first.call('withdraw_prepare', { exchange: 'aster', amount: '6', network: 'bsc' }),
  );
  const sent = body(await first.call('withdraw_confirm', { withdrawalId: planned.withdrawalId }));
  assert.equal(sent.status, 'unknown', JSON.stringify(sent));
  assert.equal(
    (await first.call('withdraw_confirm', { withdrawalId: planned.withdrawalId })) && state.posts.length,
    1,
  );
  const step1 = await asterPays(world, 'bsc', 6n * 10n ** 18n);
  state.history = [
    {
      id: '555',
      type: 'WITHDRAW',
      asset: 'USDT',
      amount: '6',
      state: 'SUCCESS',
      txHash: step1,
      time: Date.now(),
      chainId: 56,
    },
  ];
  // The Aster wallet has no BNB now: step 1's arrival is proved and journaled, step 2 is not sent.
  await world.chains.bsc.anvil.client.setBalance({ address: ASTER_TEST_ADDRESS, value: 0n });
  let answer = body(await first.call('withdraw_status', { withdrawalId: planned.withdrawalId }));
  assert.equal(answer.status, 'pending', JSON.stringify(answer));
  assert.match(answer.note, /step 2 was not sent now: .*INSUFFICIENT_GAS|less than the network fee/);
  assert.equal(
    withdrawalRecord(world, planned.withdrawalId).outcome.step1.arrivedUnits,
    String(6n * 10n ** 18n),
  );
  assert.equal(withdrawalRecord(world, planned.withdrawalId).step2, undefined);
  await first.close();
  // A restart; the wallet has BNB again: step 2 once.
  await world.chains.bsc.anvil.client.setBalance({ address: ASTER_TEST_ADDRESS, value: 10n ** 18n });
  const second = await world.open();
  answer = body(await second.call('withdraw_status', { withdrawalId: planned.withdrawalId }));
  assert.equal(answer.status, 'pending', JSON.stringify(answer));
  assert.ok(answer.step2?.txHash);
  for (let i = 0; i < 2; i += 1) {
    const again = body(await second.call('withdraw_status', { withdrawalId: planned.withdrawalId }));
    assert.equal(again.status, 'arrived', JSON.stringify(again));
    assert.equal(again.step2.txHash, answer.step2.txHash);
  }
  assert.equal(await world.chains.bsc.anvil.client.getTransactionCount({ address: ASTER_TEST_ADDRESS }), 1);
  assert.equal(state.posts.length, 1);
});

test('decision 11: without native coin for step 2 in the Aster wallet the withdrawal is refused before step 1', async (t) => {
  const { world, state } = await setup(t);
  await world.chains.bsc.anvil.client.setBalance({ address: ASTER_TEST_ADDRESS, value: 0n });
  const session = await world.open();
  const answer = body(
    await session.call('withdraw_prepare', { exchange: 'aster', amount: '6', network: 'bsc' }),
  );
  assert.equal(answer.error, 'INSUFFICIENT_GAS', JSON.stringify(answer));
  assert.match(answer.message, new RegExp(ASTER_TEST_ADDRESS));
  assert.equal(answer.nothingWithdrawn, true);
  assert.equal(state.posts.length, 0);
  assert.equal(NETWORKS.bsc.nativeSymbol, 'BNB');
});
