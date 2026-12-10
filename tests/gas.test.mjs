// Spec v3 (gas in the plan): topup_prepare reads the hot wallet's native coin and the network fee
// on the plan's network (D-G1), holds INSUFFICIENT_GAS or GAS_ESTIMATE_FAILED without a plan
// (D-G2), and topup_confirm reads the native balance again right before signing and compares it
// with the fee it signs with (D-G3). Criteria 8, 9 and 10.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { formatUnits } from '../src/amount.mjs';
import { gasLimitFor, maxNetworkFee } from '../src/chain.mjs';
import { NETWORKS } from '../src/networks.mjs';
import { planHash } from '../src/plan.mjs';
import { body, TEST_KEY_ADDRESS } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const DECIMAL = /^\d+(\.\d+)?$/;
const TEN_COINS = 10n * 10n ** 18n;

function countSignatures(session) {
  const signer = session.app.credentials.signer();
  const counter = { signs: 0 };
  const sign = signer.signTransfer.bind(signer);
  signer.signTransfer = (...args) => {
    counter.signs += 1;
    return sign(...args);
  };
  return counter;
}

function journalFiles(w) {
  const dir = path.join(w.stateDir, 'plans');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')) : [];
}

const WEI = (decimal) => {
  const [whole, fraction = ''] = decimal.split('.');
  return BigInt(whole + fraction.padEnd(18, '0'));
};

test('gas pure helpers: gas limit = estimate x 1.2; fee = limit x maxFeePerGas, or x gasPrice on a legacy chain', () => {
  assert.equal(gasLimitFor(50_000n), 60_000n);
  assert.equal(gasLimitFor(51_234n), 61_480n);
  assert.equal(maxNetworkFee(60_000n, { maxFeePerGas: 3n, maxPriorityFeePerGas: 1n }), 180_000n);
  assert.equal(maxNetworkFee(60_000n, { gasPrice: 5n }), 300_000n);
});

for (const [key, exchange, label, symbol] of [
  ['bsc', 'binance', 'BNB Smart Chain', 'BNB'],
  ['arbitrum', 'bybit', 'Arbitrum One', 'ETH'],
]) {
  test(`criterion 8 (${key}): the plan carries hotWalletGas in the hash, and the card shows the gas line`, async (t) => {
    const w = await world(t);
    const session = await w.open();
    const { answer } = await prepare(session, { exchange, amount: '2', network: key });
    assert.equal(answer.status, 'planned', JSON.stringify(answer));
    const { plan } = answer;
    const gas = plan.hotWalletGas;
    assert.ok(gas, JSON.stringify(plan));
    assert.deepEqual(Object.keys(gas).sort(), ['balance', 'enough', 'estimatedFee', 'symbol']);
    assert.equal(gas.symbol, symbol);
    assert.equal(gas.symbol, NETWORKS[key].nativeSymbol);
    assert.equal(gas.enough, true);
    assert.equal(typeof gas.balance, 'string');
    assert.equal(typeof gas.estimatedFee, 'string');
    assert.match(gas.balance, DECIMAL);
    assert.match(gas.estimatedFee, DECIMAL);
    const onChain = await w.chains[key].anvil.client.getBalance({ address: TEST_KEY_ADDRESS });
    assert.equal(gas.balance, formatUnits(onChain, 18));
    assert.ok(WEI(gas.estimatedFee) > 0n, gas.estimatedFee);
    assert.ok(WEI(gas.estimatedFee) <= onChain);
    // Covered by the plan hash, like hotWalletBalance.
    assert.equal(plan.hash, planHash(plan));
    assert.notEqual(planHash({ ...plan, hotWalletGas: { ...gas, balance: '0' } }), plan.hash);
    assert.notEqual(planHash({ ...plan, hotWalletGas: { ...gas, estimatedFee: '0' } }), plan.hash);
    const sent = await confirm(session, plan.planId);
    assert.equal(sent.answer.status, 'sent', JSON.stringify(sent.answer));
    const card = session.cards[0].message;
    const line = `Hot-wallet ${symbol} on ${label}: ${gas.balance} ${symbol}; network fee up to ${gas.estimatedFee} ${symbol}`;
    assert.ok(card.split('\n').includes(line), `card lacks "${line}":\n${card}`);
  });
}

test('criterion 9: no native coin at prepare -> INSUFFICIENT_GAS naming balance, fee and coin; no plan, no journal record, zero sends', async (t) => {
  const w = await world(t);
  const session = await w.open();
  await w.chains.bsc.anvil.client.setBalance({ address: TEST_KEY_ADDRESS, value: 0n });
  const counter = countSignatures(session);
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  assert.equal(answer.error, 'INSUFFICIENT_GAS', JSON.stringify(answer));
  assert.equal(answer.hold, true);
  assert.equal(answer.nothingSent, true);
  assert.equal(answer.plan, undefined);
  assert.match(answer.message, /holds 0 BNB on BNB Smart Chain/);
  assert.match(answer.message, /network fee of up to \d+(\.\d+)? BNB/);
  assert.deepEqual(journalFiles(w), [], 'no journal record');
  assert.equal(counter.signs, 0);
  assert.equal(await w.hotTxCount(), 0);
  assert.equal((await w.outgoing()).length, 0);
});

test('criterion 9: a failed fee estimate at prepare -> GAS_ESTIMATE_FAILED, no plan, no journal record', async (t) => {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  w.proxy.fault = 'estimateFails';
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  assert.equal(answer.error, 'GAS_ESTIMATE_FAILED', JSON.stringify(answer));
  assert.equal(answer.nothingSent, true);
  assert.equal(answer.plan, undefined);
  assert.deepEqual(journalFiles(w), [], 'no journal record');
  assert.equal(await w.hotTxCount(), 0);
});

test('criterion 10: native coin withdrawn after prepare -> INSUFFICIENT_GAS, nothing signed or journaled, reservation cleared; the next plan is confirmable', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const counter = countSignatures(session);
  const { client } = w.chains.bsc.anvil;
  const { plan } = (await prepare(session, { exchange: 'binance', amount: '2' })).answer;
  await client.setBalance({ address: TEST_KEY_ADDRESS, value: 0n });
  const { answer } = await confirm(session, plan.planId);
  assert.equal(answer.error, 'INSUFFICIENT_GAS', JSON.stringify(answer));
  assert.equal(answer.nothingSent, true);
  assert.equal(answer.planId, plan.planId);
  assert.match(answer.message, /holds 0 BNB on BNB Smart Chain/);
  assert.match(answer.message, /Nothing was sent/);
  assert.equal(counter.signs, 0, 'nothing signed');
  const record = session.app.journal.load(plan.planId);
  assert.equal(record.state, 'prepared');
  assert.equal(record.tx, undefined, 'no signed transaction journaled');
  assert.equal(record.nonceReservation, undefined, 'the nonce reservation is cleared');
  assert.equal(await w.hotTxCount(), 0);
  // Refunded: the next plan from the wallet is confirmed and sent.
  await client.setBalance({ address: TEST_KEY_ADDRESS, value: TEN_COINS });
  const next = (await prepare(session, { exchange: 'binance', amount: '2' })).answer;
  assert.equal(next.status, 'planned', JSON.stringify(next));
  const sent = await confirm(session, next.plan.planId);
  assert.equal(sent.answer.status, 'sent', JSON.stringify(sent.answer));
  assert.equal((await w.outgoing()).length, 1);
  const status = body(await session.call('topup_status', { planId: plan.planId }));
  assert.equal(status.error, 'PLAN_NOT_SENT', JSON.stringify(status));
});

test('criterion 10: the confirm check uses the fee it signs with: one wei short holds, the exact fee sends', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const counter = countSignatures(session);
  const { client } = w.chains.bsc.anvil;
  const { plan } = (await prepare(session, { exchange: 'binance', amount: '2' })).answer;
  const fee = WEI(plan.hotWalletGas.estimatedFee);
  await client.setBalance({ address: TEST_KEY_ADDRESS, value: fee - 1n });
  const short = await confirm(session, plan.planId);
  assert.equal(short.answer.error, 'INSUFFICIENT_GAS', JSON.stringify(short.answer));
  assert.equal(counter.signs, 0);
  // Exactly the fee: enough for fundkit, and the node takes the transaction (its own fee check).
  await client.setBalance({ address: TEST_KEY_ADDRESS, value: fee });
  const sent = await confirm(session, plan.planId);
  assert.equal(sent.answer.status, 'sent', JSON.stringify(sent.answer));
  assert.equal(counter.signs, 1);
  assert.equal((await w.outgoing()).length, 1);
});
