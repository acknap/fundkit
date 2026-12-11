// End-to-end top-ups against local anvil chains with the mock USDT, fake exchange clients, a fake
// Doppler (serving the known test key to the real signer process) and a fake elicitation client.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { encodeAbiParameters, keccak256 } from 'viem';
import { NETWORKS } from '../src/networks.mjs';
import { planHash } from '../src/plan.mjs';
import { binanceDeposit, bybitDeposit, DEPOSIT_ADDRESS } from './fakes.mjs';
import { body, deliverSecret, FAKE_KEYS, pastTokenCard, privateDir, TEST_KEY_ADDRESS } from './helpers.mjs';
import { APPROVE, confirm, nonceReservation, prepare, signedTransfer, UNITS, world } from './world.mjs';

test('prepare: a complete, hashed plan', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  assert.equal(answer.status, 'planned', JSON.stringify(answer));
  const plan = answer.plan;
  assert.match(plan.planId, /^tp-[0-9a-f]{32}$/);
  assert.equal(plan.hotWallet, TEST_KEY_ADDRESS);
  assert.equal(plan.exchange, 'binance');
  assert.equal(plan.network.key, 'bsc');
  assert.equal(plan.network.chainId, 56);
  assert.equal(plan.token.contract, NETWORKS.bsc.usdt);
  assert.equal(plan.token.decimals, 18);
  assert.equal(plan.depositAddress.address, DEPOSIT_ADDRESS);
  assert.match(plan.depositAddress.source, /Binance/);
  assert.match(plan.depositAddress.readAt, /Z$/);
  assert.equal(plan.amount, '2');
  assert.equal(plan.amountUnits, (2n * UNITS.bsc).toString());
  assert.equal(plan.hotWalletBalance, '10');
  assert.equal(plan.hotWalletBalanceNetwork, 'bsc');
  assert.equal(plan.depositMinimum.text, 'Destination deposit minimum unknown.');
  assert.equal(Date.parse(plan.expiresAt) - Date.parse(plan.createdAt), 15 * 60_000);
  assert.equal(plan.hash, planHash(plan));
  assert.equal(await w.hotTxCount(), 0);
});

test('confirm: exactly one transfer of the exact amount; repeated confirms and a restart send nothing more', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer: prepared } = await prepare(session, { exchange: 'binance', amount: '2' });
  const plan = prepared.plan;

  const first = await confirm(session, plan.planId);
  assert.equal(first.answer.status, 'sent', JSON.stringify(first.answer));
  assert.match(first.answer.txHash, /^0x[0-9a-f]{64}$/);
  assert.equal(first.answer.explorer, `https://bscscan.com/tx/${first.answer.txHash}`);
  assert.equal(session.cards.length, 1);
  const card = session.cards[0].message;
  for (const value of [
    plan.planId,
    plan.hotWallet,
    'Binance',
    NETWORKS.bsc.label,
    '56',
    plan.token.contract,
    plan.depositAddress.address,
    plan.depositAddress.source,
    plan.depositAddress.readAt,
    '2 USDT',
    '10 USDT',
    plan.expiresAt,
    plan.hash,
    'Destination deposit minimum unknown.',
  ]) {
    assert.ok(card.includes(value), `card shows ${value}`);
  }

  const transfers = await w.outgoing();
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].args.to, DEPOSIT_ADDRESS);
  assert.equal(transfers[0].args.value, 2n * UNITS.bsc);
  assert.equal(transfers[0].transactionHash, first.answer.txHash);

  const second = await confirm(session, plan.planId);
  assert.equal(second.answer.txHash, first.answer.txHash);
  assert.equal(second.answer.already, true);
  assert.equal(session.cards.length, 1, 'no second card');
  assert.equal(await w.hotTxCount(), 1);

  await session.close();
  const restarted = await w.open();
  const third = await confirm(restarted, plan.planId);
  assert.equal(third.answer.txHash, first.answer.txHash);
  assert.equal(restarted.cards.length, 0);
  assert.equal(await w.hotTxCount(), 1);
  assert.equal((await w.outgoing()).length, 1);
});

test('confirm: concurrent confirms of one plan send once', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const results = await Promise.all([1, 2, 3].map(() => confirm(session, answer.plan.planId)));
  const sent = results.filter((r) => r.answer.status === 'sent' && !r.answer.already);
  assert.equal(sent.length, 1, JSON.stringify(results.map((r) => r.answer)));
  assert.equal(await w.hotTxCount(), 1);
});

test('refusals send nothing: declined or dismissed card', async (t) => {
  const w = await world(t, { elicit: () => ({ action: 'decline' }) });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const declined = await confirm(session, answer.plan.planId);
  assert.equal(declined.result.isError, true);
  assert.equal(declined.answer.error, 'CARD_DECLINED');
  assert.match(declined.answer.message, /nothing was sent/i);
  w.answers.elicit = () => ({ action: 'cancel' });
  const { answer: other } = await prepare(session, { exchange: 'binance', amount: '2' });
  assert.equal((await confirm(session, other.plan.planId)).answer.error, 'CARD_DECLINED');
  // A declined plan stays refused even if confirmed again.
  w.answers.elicit = APPROVE;
  assert.equal((await confirm(session, answer.plan.planId)).answer.error, 'CARD_DECLINED');
  assert.equal(await w.hotTxCount(), 0);
});

// Review finding 1: the card waits until the plan's expiry, not the SDK's 60 s default; no answer
// (timeout or transport error) is not a decline and leaves the plan confirmable.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const planState = (w, planId) =>
  JSON.parse(fs.readFileSync(path.join(w.stateDir, 'plans', `${planId}.json`), 'utf8')).state;

test('card: an approval after 65 seconds sends exactly one transfer', async (t) => {
  const w = await world(t, {
    elicit: async () => {
      await sleep(65_000);
      return APPROVE();
    },
  });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const sent = await confirm(session, answer.plan.planId, { timeout: 120_000 });
  assert.equal(sent.answer.status, 'sent', JSON.stringify(sent.answer));
  assert.equal(session.cards.length, 1);
  assert.equal((await w.outgoing()).length, 1);
});

test('card: no answer until the plan expires -> nothing sent, not declined, a later confirm opens a new card', async (t) => {
  const w = await world(t, { elicit: () => new Promise(() => {}) });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const planId = answer.plan.planId;
  // The plan expires 3 seconds from now on the server's clock: the card waits exactly that long.
  w.clock.offsetMs = 15 * 60_000 - 3_000;
  const started = Date.now();
  const silent = await confirm(session, planId, { timeout: 120_000 });
  const waited = Date.now() - started;
  assert.equal(silent.answer.error, 'CARD_NO_ANSWER', JSON.stringify(silent.answer));
  assert.match(silent.answer.message, /no answer/i);
  assert.match(silent.answer.message, /nothing was sent/i);
  assert.equal(silent.answer.nothingSent, true);
  assert.ok(waited >= 2_500 && waited < 30_000, `the card waited until the expiry (${waited} ms)`);
  assert.equal(planState(w, planId), 'prepared', 'the plan is not marked declined');
  assert.equal(await w.hotTxCount(), 0);
  // Before expiry (the server clock set back), a new confirm opens a new card.
  w.clock.offsetMs = 0;
  w.answers.elicit = APPROVE;
  const sent = await confirm(session, planId);
  assert.equal(sent.answer.status, 'sent', JSON.stringify(sent.answer));
  assert.equal(session.cards.length, 2);
  assert.equal((await w.outgoing()).length, 1);
});

test('card: a transport error is no answer, not a decline; the plan stays confirmable', async (t) => {
  const w = await world(t, {
    elicit: () => {
      throw new Error('the host lost the card');
    },
  });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const failed = await confirm(session, answer.plan.planId);
  assert.equal(failed.answer.error, 'CARD_NO_ANSWER', JSON.stringify(failed.answer));
  assert.match(failed.answer.message, /no answer/i);
  assert.equal(planState(w, answer.plan.planId), 'prepared');
  w.answers.elicit = APPROVE;
  assert.equal((await confirm(session, answer.plan.planId)).answer.status, 'sent');
  assert.equal(session.cards.length, 2);
  assert.equal((await w.outgoing()).length, 1);
});

test('refusals send nothing: expired plan', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  w.clock.offsetMs = 15 * 60_000 + 1000;
  const expired = await confirm(session, answer.plan.planId);
  assert.equal(expired.answer.error, 'PLAN_EXPIRED');
  assert.equal(session.cards.length, 0);
  assert.equal(await w.hotTxCount(), 0);
});

test('refusals send nothing: plan expires while the card is open', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  w.answers.elicit = () => {
    w.clock.offsetMs = 16 * 60_000;
    return APPROVE();
  };
  assert.equal((await confirm(session, answer.plan.planId)).answer.error, 'PLAN_EXPIRED');
  assert.equal(await w.hotTxCount(), 0);
});

test('refusals send nothing: deposit address changed between prepare and confirm', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  w.clients.binance.state.address = '0x00000000000000000000000000000000000000cc';
  const changed = await confirm(session, answer.plan.planId);
  assert.equal(changed.answer.error, 'ADDRESS_CHANGED');
  assert.match(changed.answer.message, /nothing was sent/i);
  assert.equal(await w.hotTxCount(), 0);
});

test('refusals send nothing: amount above the on-chain balance', async (t) => {
  const w = await world(t, { balance: '1.5' });
  const session = await w.open();
  const { result, answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  assert.equal(result.isError, true);
  assert.equal(answer.error, 'INSUFFICIENT_BALANCE');
  assert.match(answer.message, /1\.5 USDT/);
  // The balance falls after prepare: confirm refuses too.
  const { answer: ok } = await prepare(session, { exchange: 'binance', amount: '1' });
  // MockUSDT storage: totalSupply slot 0, balanceOf slot 1. Set the hot wallet's balance to 0.
  await w.chains.bsc.anvil.client.setStorageAt({
    address: NETWORKS.bsc.usdt,
    index: keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [TEST_KEY_ADDRESS, 1n])),
    value: `0x${'0'.repeat(64)}`,
  });
  assert.equal(await w.chains.bsc.usdt.balanceOf(TEST_KEY_ADDRESS), 0n);
  const refused = await confirm(session, ok.plan.planId);
  assert.equal(refused.answer.error, 'INSUFFICIENT_BALANCE');
  assert.equal(await w.hotTxCount(), 0);
});

test('refusals send nothing: more decimals than the token allows', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, {
    exchange: 'binance',
    amount: '0.1234567',
    network: 'arbitrum',
  });
  assert.equal(answer.error, 'AMOUNT_TOO_PRECISE');
  assert.equal(
    (await prepare(session, { exchange: 'binance', amount: '1e3' })).answer.error,
    'AMOUNT_INVALID',
  );
  assert.equal(await w.hotTxCount('arbitrum'), 0);
  assert.equal(await w.hotTxCount('bsc'), 0);
});

test('hold: token decimals on-chain differ from the table', async (t) => {
  const w = await world(t, { usdtDecimals: { bsc: 6 } });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  assert.equal(answer.error, 'DECIMALS_MISMATCH');
  assert.equal(await w.hotTxCount(), 0);
});

test('hold: a published deposit minimum is enforced', async (t) => {
  const w = await world(t, { bybit: { chains: { bsc: { chainDeposit: '1', depositMin: '5' } } } });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'bybit', amount: '2' });
  assert.equal(answer.error, 'BELOW_DEPOSIT_MINIMUM');
  const { answer: fine } = await prepare(session, { exchange: 'bybit', amount: '5' });
  assert.equal(fine.plan.depositMinimum.value, '5');
  assert.equal(fine.plan.depositMinimum.known, true);
});

test('hold: an amount at or below a readable Binance depositDust holds; the plan and card show it (finding 5)', async (t) => {
  const w = await world(t, { binance: { networks: { bsc: { depositDust: '2' } } } });
  const session = await w.open();
  for (const amount of ['2', '1.5', '2.000']) {
    const { answer } = await prepare(session, { exchange: 'binance', amount });
    assert.equal(answer.error, 'BELOW_DEPOSIT_DUST', `${amount}: ${JSON.stringify(answer)}`);
    assert.match(answer.message, /depositDust/);
    assert.match(answer.message, /2 USDT/);
  }
  const { answer: above } = await prepare(session, { exchange: 'binance', amount: '2.01' });
  assert.equal(above.status, 'planned', JSON.stringify(above));
  assert.equal(above.plan.depositDust.value, '2');
  assert.equal(above.plan.depositMinimum.text, 'Destination deposit minimum unknown.');
  const sent = await confirm(session, above.plan.planId);
  assert.equal(sent.answer.status, 'sent', JSON.stringify(sent.answer));
  assert.match(session.cards[0].message, /depositDust/);
  assert.match(session.cards[0].message, /2 USDT/);
  w.clients.binance.state.networks = { bsc: { depositDust: 'n/a' } };
  assert.equal(
    (await prepare(session, { exchange: 'binance', amount: '3' })).answer.error,
    'DEPOSIT_DUST_UNREADABLE',
  );
  assert.equal((await w.outgoing()).length, 1);
});

// The node refuses the broadcast for too little BNB (the gas estimate passes on anvil). Since
// review finding 2 an error answer to the broadcast cannot prove the transaction never left, so
// it is reported as unknown with the hash, in plain words, and never sent again. Spec v3: prepare
// and the confirm gas recheck hold INSUFFICIENT_GAS without BNB (tests/gas.test.mjs), so here the
// BNB is withdrawn after the recheck, just before the broadcast reaches the node.
test('gas failure: the native coin gone at the broadcast -> reported in plain words with the hash; nothing moves', async (t) => {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  w.proxy.onRequest = async (data) => {
    if (data.includes('eth_sendRawTransaction')) {
      await w.chains.bsc.anvil.client.setBalance({ address: TEST_KEY_ADDRESS, value: 0n });
    }
  };
  const failed = await confirm(session, answer.plan.planId);
  w.proxy.onRequest = null;
  assert.equal(failed.answer.status, 'unknown', JSON.stringify(failed.answer));
  assert.match(failed.answer.txHash, /^0x[0-9a-f]{64}$/);
  assert.match(failed.answer.message, /too little BNB/);
  // Decision 10: the node's own words are part of the answer.
  assert.match(failed.answer.message, /the node answered: .*insufficient funds/i);
  const again = await confirm(session, answer.plan.planId);
  assert.equal(again.answer.txHash, failed.answer.txHash);
  const status = body(await session.call('topup_status', { planId: answer.plan.planId }));
  assert.equal(status.status, 'unknown', JSON.stringify(status));
  assert.match(status.broadcastNote, /too little BNB/);
  assert.match(status.broadcastNote, /the node answered: .*insufficient funds/i);
  assert.match(failed.answer.message, /BNB/);
  assert.equal(await w.hotTxCount(), 0);
  assert.equal((await w.outgoing()).length, 0);
});

// Decision 10: a failure before the broadcast attempt (here the fee estimate) is reported in plain
// words and nothing is sent; nothing is journaled, so the plan stays confirmable.
test('gas: a failed fee estimate before the broadcast -> GAS_ESTIMATE_FAILED in plain words, nothing sent', async (t) => {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const counter = countSignatures(session);
  w.proxy.fault = 'estimateFails';
  const failed = await confirm(session, answer.plan.planId);
  assert.equal(failed.answer.error, 'GAS_ESTIMATE_FAILED', JSON.stringify(failed.answer));
  assert.equal(failed.answer.nothingSent, true);
  assert.match(failed.answer.message, /^Not sent: the hot wallet 0x[0-9a-fA-F]{40} has too little BNB/);
  assert.equal(counter.signs, 0);
  assert.equal(session.app.journal.load(answer.plan.planId).tx, undefined);
  assert.equal(await w.hotTxCount(), 0);
  w.proxy.fault = null;
  const later = await confirm(session, answer.plan.planId);
  assert.equal(later.answer.status, 'sent', JSON.stringify(later.answer));
  assert.equal((await w.outgoing()).length, 1);
});

test('status: pending before mining, credited once the exchange reports the hash', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  await w.chains.bsc.anvil.client.setAutomine(false);
  const sent = await confirm(session, answer.plan.planId);
  assert.equal(sent.answer.status, 'sent', JSON.stringify(sent.answer));
  const before = body(await session.call('topup_status', { planId: answer.plan.planId }));
  assert.equal(before.status, 'pending');
  assert.equal(before.onChain.mined, false);
  await w.chains.bsc.anvil.client.mine({ blocks: 1 });
  const mined = body(await session.call('topup_status', { planId: answer.plan.planId }));
  assert.equal(mined.status, 'pending');
  assert.equal(mined.onChain.mined, true);
  assert.equal(mined.onChain.success, true);
  w.clients.binance.state.deposits = [binanceDeposit({ txId: sent.answer.txHash, status: 0 })];
  assert.equal(body(await session.call('topup_status', { planId: answer.plan.planId })).status, 'pending');
  w.clients.binance.state.deposits = [binanceDeposit({ txId: sent.answer.txHash, status: 8 })];
  const held = body(await session.call('topup_status', { planId: answer.plan.planId }));
  assert.equal(held.status, 'held');
  assert.equal(held.exchangeStatus.text, 'Waiting User confirm');
  w.clients.binance.state.deposits = [binanceDeposit({ txId: sent.answer.txHash, status: 1, amount: '2' })];
  const credited = body(await session.call('topup_status', { planId: answer.plan.planId }));
  assert.equal(credited.status, 'credited');
  assert.equal(credited.amount, '2');
  assert.equal(credited.txHash, sent.answer.txHash);
  // The lookup filters by the hash and starts shortly before the plan was created (finding 7).
  const lookups = w.clients.binance.calls.filter(([name]) => name === 'sapiGetCapitalDepositHisrec');
  const created = Date.parse(answer.plan.createdAt);
  assert.equal(lookups.at(-1)[1].txId, sent.answer.txHash);
  assert.ok(lookups.at(-1)[1].startTime <= created && lookups.at(-1)[1].startTime >= created - 3_600_000);
});

test('one exchange client per exchange is reused across prepare, confirm and status (finding 9)', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  await confirm(session, answer.plan.planId);
  await session.call('topup_status', { planId: answer.plan.planId });
  await prepare(session, { exchange: 'bybit', amount: '2' });
  await prepare(session, { exchange: 'bybit', amount: '3' });
  assert.deepEqual(w.builds, { binance: 1, bybit: 1 });
});

test('network choice through topup_prepare (criterion 5)', async (t) => {
  const w = await world(t, {
    binance: { networks: { bsc: { depositEnable: false }, arbitrum: { depositEnable: true } } },
    bybit: { chains: { bsc: { chainDeposit: '0' }, arbitrum: { chainDeposit: '0' } } },
  });
  const session = await w.open();
  const arb = await prepare(session, { exchange: 'binance', amount: '2' });
  assert.equal(arb.answer.plan.network.key, 'arbitrum');
  assert.equal(arb.answer.plan.amountUnits, (2n * UNITS.arbitrum).toString());
  const none = await prepare(session, { exchange: 'bybit', amount: '2' });
  assert.equal(none.answer.error, 'NO_NETWORK_ENABLED');
  assert.match(none.answer.message, /BNB Smart Chain/);
  assert.match(none.answer.message, /Arbitrum One/);
  w.clients.binance.state.networks = { bsc: { depositEnable: true }, arbitrum: { depositEnable: true } };
  assert.equal((await prepare(session, { exchange: 'binance', amount: '2' })).answer.plan.network.key, 'bsc');
});

test('arbitrum: a named network sends on Arbitrum One to Bybit', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'bybit', amount: '2', network: 'arbitrum' });
  assert.equal(answer.plan.network.chainId, 42161);
  const sent = await confirm(session, answer.plan.planId);
  assert.equal(sent.answer.explorer, `https://arbiscan.io/tx/${sent.answer.txHash}`);
  const transfers = await w.outgoing('arbitrum');
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].args.value, 2_000_000n);
  assert.equal(await w.hotTxCount('bsc'), 0);
  w.clients.bybit.state.deposits = [bybitDeposit({ txID: sent.answer.txHash, status: 3, chain: 'ARBI' })];
  assert.equal(body(await session.call('topup_status', { planId: answer.plan.planId })).status, 'credited');
});

test('an unknown broadcast outcome is reported as unknown and never retried', async (t) => {
  const w = await world(t, { dropBroadcast: true });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const first = await confirm(session, answer.plan.planId);
  assert.equal(first.answer.status, 'unknown', JSON.stringify(first.answer));
  assert.match(first.answer.txHash, /^0x[0-9a-f]{64}$/);
  assert.match(first.answer.message, /unknown/i);
  assert.equal(await w.hotTxCount(), 1, 'the node did receive the one broadcast');
  const again = await confirm(session, answer.plan.planId);
  assert.equal(again.answer.status, 'unknown');
  assert.equal(again.answer.txHash, first.answer.txHash);
  assert.equal(again.answer.already, true);
  assert.equal(session.cards.length, 1);
  assert.equal(await w.hotTxCount(), 1);
  assert.equal((await w.outgoing()).length, 1);
  const status = body(await session.call('topup_status', { planId: answer.plan.planId }));
  assert.equal(status.onChain.mined, true);
});

// Review finding 2: once the signed transaction is journaled, only a confirmed success is reported
// as sent; everything else is unknown with the hash, and topup_status reads the chain by hash.
async function followToCredit(w, session, planId, txHash) {
  const mined = body(await session.call('topup_status', { planId }));
  assert.equal(mined.onChain.mined, true, JSON.stringify(mined));
  assert.equal(mined.onChain.success, true);
  assert.equal(mined.status, 'pending', JSON.stringify(mined));
  assert.equal(mined.txHash, txHash);
  w.clients.binance.state.deposits = [binanceDeposit({ txId: txHash, status: 1, amount: '2' })];
  const credited = body(await session.call('topup_status', { planId }));
  assert.equal(credited.status, 'credited', JSON.stringify(credited));
  assert.equal(credited.amount, '2');
}

function assertUnknownWithHash(answer) {
  assert.equal(answer.status, 'unknown', JSON.stringify(answer));
  assert.match(answer.txHash, /^0x[0-9a-f]{64}$/);
  assert.equal(answer.explorer, `https://bscscan.com/tx/${answer.txHash}`);
  assert.notEqual(answer.nothingSent, true);
  assert.doesNotMatch(answer.message, /nothing was sent|not sent/i);
}

test('broadcast: a journal write failing after the broadcast -> unknown with the hash, never "nothing sent"', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const { journal } = session.app;
  const save = journal.save.bind(journal);
  journal.save = (record) => {
    if (record.tx && record.state !== 'signed') {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    }
    return save(record);
  };
  const first = await confirm(session, answer.plan.planId);
  journal.save = save;
  assertUnknownWithHash(first.answer);
  const transfers = await w.outgoing();
  assert.equal(transfers.length, 1, 'the transfer was mined');
  assert.equal(transfers[0].transactionHash, first.answer.txHash);
  const again = await confirm(session, answer.plan.planId);
  assert.equal(again.answer.txHash, first.answer.txHash);
  assert.equal(await w.hotTxCount(), 1, 'never re-signed or re-broadcast');
  await followToCredit(w, session, answer.plan.planId, first.answer.txHash);
});

test('broadcast: a JSON-RPC error answer after the node took the transaction -> unknown; status reads the chain', async (t) => {
  const w = await world(t, { broadcastFault: 'error' });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const first = await confirm(session, answer.plan.planId);
  assertUnknownWithHash(first.answer);
  assert.equal((await w.outgoing()).length, 1, 'the transfer was mined');
  const again = await confirm(session, answer.plan.planId);
  assertUnknownWithHash(again.answer);
  assert.equal(again.answer.txHash, first.answer.txHash);
  assert.equal(await w.hotTxCount(), 1);
  await followToCredit(w, session, answer.plan.planId, first.answer.txHash);
});

test('status: a legacy "rejected" journal entry is checked on-chain too', async (t) => {
  const w = await world(t, { broadcastFault: 'error' });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const first = await confirm(session, answer.plan.planId);
  // Rewrite the entry the way fundkit 0.3.0 at a3572aa journaled an RPC error answer.
  const { journal } = session.app;
  const record = journal.load(answer.plan.planId);
  journal.save({
    ...record,
    state: 'rejected',
    failure: { code: 'BROADCAST_REJECTED', message: 'Not sent: the network refused the transaction.' },
  });
  assertUnknownWithHash((await confirm(session, answer.plan.planId)).answer);
  await followToCredit(w, session, answer.plan.planId, first.answer.txHash);
});

test('status: a transaction the node never saw is unknown, and stays unknown (never failed) once its nonce is used', async (t) => {
  const w = await world(t, { broadcastFault: 'swallow' });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const first = await confirm(session, answer.plan.planId);
  assertUnknownWithHash(first.answer);
  assert.equal(await w.hotTxCount(), 0, 'the proxy never forwarded it');
  const unknown = body(await session.call('topup_status', { planId: answer.plan.planId }));
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  assert.equal(unknown.onChain.mined, false);
  assert.equal(unknown.onChain.seenByNode, false);
  // Another transaction from the hot wallet takes the same nonce. The node still shows no receipt
  // for our hash, but that alone cannot prove our transaction was not mined (review round 2, B2).
  const { anvil } = w.chains.bsc;
  await anvil.client.impersonateAccount({ address: TEST_KEY_ADDRESS });
  const other = await anvil.client.sendTransaction({
    account: TEST_KEY_ADDRESS,
    to: TEST_KEY_ADDRESS,
    value: 0n,
    chain: null,
  });
  await anvil.client.waitForTransactionReceipt({ hash: other });
  const later = body(await session.call('topup_status', { planId: answer.plan.planId }));
  assert.equal(later.status, 'unknown', JSON.stringify(later));
  assert.match(later.message, /no receipt/);
  assert.match(later.message, /nonce/);
  assert.match(later.message, /explorer/);
  assert.equal(later.explorer, `https://bscscan.com/tx/${first.answer.txHash}`);
  assert.doesNotMatch(JSON.stringify(later), /moved no USDT|can never be mined/);
  assert.equal((await w.outgoing()).length, 0);
});

// Review round 2, B2: a mined, credited transfer read through a node that answers null for its
// receipt and its transaction (load-balanced RPC, pruned transaction index) while the wallet's
// nonce has moved on. On 483ee59 this was reported `failed ... it moved no USDT`.
test('status: a mined transfer seen through a node without its receipt is credited/held when the exchange lists it, else unknown, never failed', async (t) => {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const { planId } = answer.plan;
  const sent = await confirm(session, planId);
  assert.equal(sent.answer.status, 'sent', JSON.stringify(sent.answer));
  const { txHash } = sent.answer;
  assert.equal((await w.outgoing()).length, 1, 'the transfer was mined');
  w.clients.binance.state.deposits = [binanceDeposit({ txId: txHash, status: 1, amount: '2' })];
  const consistent = body(await session.call('topup_status', { planId }));
  assert.equal(consistent.status, 'credited', JSON.stringify(consistent));

  w.proxy.fault = 'noReceipt';
  const credited = body(await session.call('topup_status', { planId }));
  assert.equal(credited.status, 'credited', JSON.stringify(credited));
  assert.equal(credited.amount, '2');
  assert.equal(credited.txHash, txHash);
  assert.equal(credited.onChain.receiptVisible, false);

  w.clients.binance.state.deposits = [binanceDeposit({ txId: txHash, status: 8 })];
  const held = body(await session.call('topup_status', { planId }));
  assert.equal(held.status, 'held', JSON.stringify(held));
  assert.equal(held.exchangeStatus.text, 'Waiting User confirm');

  w.clients.binance.state.deposits = [];
  const unknown = body(await session.call('topup_status', { planId }));
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  assert.match(unknown.message, /this RPC node shows no receipt/);
  assert.match(unknown.message, /nonce .* has moved on/);
  assert.match(unknown.message, /explorer/);
  assert.equal(unknown.explorer, `https://bscscan.com/tx/${txHash}`);
  assert.doesNotMatch(JSON.stringify(unknown), /moved no USDT|can never be mined/);
  assert.equal(await w.hotTxCount(), 1, 'nothing was sent again');
});

// Review round 2, N2: the journal record is read again after the card is approved; a record that
// is no longer `prepared` is answered as it stands, without signing.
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

test('confirm: the journal turns signed while the card is open -> no signature, no transfer, the journaled state', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const { planId } = answer.plan;
  const { journal } = session.app;
  const counter = countSignatures(session);
  // An intact signed transaction of this plan (review round 4: a record whose transaction cannot be
  // decoded is damaged, see tests/damaged-journal.test.mjs); nonce 7 is never used on the chain.
  const tx = await signedTransfer(answer.plan, { nonce: 7 });
  const otherHash = tx.hash;
  w.answers.elicit = () => {
    const record = journal.load(planId);
    // Repair round 7 (F3): with the nonce reservation of this plan, the record is intact.
    journal.save({ ...record, state: 'signed', nonceReservation: nonceReservation(record.plan, 7), tx });
    return APPROVE();
  };
  const result = await confirm(session, planId);
  assert.equal(result.answer.status, 'unknown', JSON.stringify(result.answer));
  assert.equal(result.answer.txHash, otherHash);
  assert.equal(result.answer.already, true);
  assert.equal(counter.signs, 0, 'no second signature');
  assert.equal(journal.load(planId).tx.hash, otherHash, 'the journaled transaction is kept');
  assert.equal(await w.hotTxCount(), 0);
  assert.equal((await w.outgoing()).length, 0);
});

test('confirm: the journal turns refused while the card is open -> that refusal, nothing signed or sent', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const { planId } = answer.plan;
  const { journal } = session.app;
  const counter = countSignatures(session);
  w.answers.elicit = () => {
    const record = journal.load(planId);
    journal.save({
      ...record,
      state: 'refused',
      refusal: { code: 'CARD_DECLINED', message: 'The owner declined the card. Nothing was sent.' },
    });
    return APPROVE();
  };
  const result = await confirm(session, planId);
  assert.equal(result.answer.error, 'CARD_DECLINED', JSON.stringify(result.answer));
  assert.equal(result.answer.nothingSent, true);
  assert.equal(counter.signs, 0);
  assert.equal(journal.load(planId).state, 'refused');
  assert.equal(await w.hotTxCount(), 0);
});

test('without elicitation support the client gets a refusal and nothing is sent', async (t) => {
  const w = await world(t);
  const session = await w.open({ elicitation: false });
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const refused = await confirm(session, answer.plan.planId);
  assert.equal(refused.answer.error, 'ELICITATION_UNSUPPORTED');
  assert.equal(await w.hotTxCount(), 0);
});

// Follow-ups, decision 6: manual entry without a Doppler session asks for the Doppler Service Token
// first (sending needs it anyway), so manual keys never leave the session without a signer.
test('credentials: no exchange keys -> CREDENTIALS_NEEDED with resume; manual entry asks for the token first, then plans', async (t) => {
  const w = await world(t);
  const session = await w.open({ withDoppler: false });
  const args = { exchange: 'binance', amount: '2' };
  const needed = await prepare(session, args);
  assert.equal(needed.answer.error, 'CREDENTIALS_NEEDED');
  assert.deepEqual(needed.answer.resume, { tool: 'topup_prepare', arguments: args });
  assert.equal(needed.answer.choiceStep.options[0].id, 'doppler');
  const submit = async (stepId, file) => body(await session.call('fundkit_secret_submit', { stepId, file }));
  let reply = body(await session.call('fundkit_credentials', { provider: 'manual', exchanges: ['binance'] }));
  assert.equal(reply.secretStep.request.label, 'Doppler Service Token');
  reply = await pastTokenCard(reply, submit, w.token);
  assert.equal(reply.secretStep.request.label, 'Binance API key', JSON.stringify(reply));
  for (const value of [FAKE_KEYS.BINANCE_APIKEY, FAKE_KEYS.BINANCE_SECRET]) {
    reply = await submit(reply.secretStep.stepId, deliverSecret(privateDir(), value));
  }
  assert.equal(reply.status, 'ready');
  assert.equal((await session.app.credentials.keysFor('binance')).source, 'manual');
  const planned = await prepare(session, args);
  assert.equal(planned.answer.status, 'planned', JSON.stringify(planned.answer));
});

// Review round 3, D7: the deposit minimum and dust threshold are compared exactly, at a precision
// that covers both operands, also beyond 36 fractional digits. On 7fdef90 a minimum of
// 0.5 written with 37 fractional digits held 2 USDT as below it.
test('minimum and dust: exact comparison beyond 36 fractional digits (below, equal, above)', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const bybitMinimum = async (depositMin, amount) => {
    w.clients.bybit.state.chains = { bsc: { chainDeposit: '1', depositMin } };
    return (await prepare(session, { exchange: 'bybit', amount, network: 'bsc' })).answer;
  };
  const zeros = (n) => '0'.repeat(n);
  // Above: the arbiter's case, 0.5 with 37 fractional digits.
  const half = await bybitMinimum(`0.5${zeros(36)}`, '2');
  assert.equal(half.status, 'planned', JSON.stringify(half));
  // Above: 1.999… with 39 nines.
  const nines = await bybitMinimum(`1.${'9'.repeat(39)}`, '2');
  assert.equal(nines.status, 'planned', JSON.stringify(nines));
  // Equal: 2 with 40 fractional zeros (the minimum is inclusive).
  const equal = await bybitMinimum(`2.${zeros(40)}`, '2');
  assert.equal(equal.status, 'planned', JSON.stringify(equal));
  // Below: a nonzero digit at position 37.
  const below = await bybitMinimum(`2.${zeros(36)}1`, '2');
  assert.equal(below.error, 'BELOW_DEPOSIT_MINIMUM', JSON.stringify(below));
  // Below: a nonzero digit at position 37 against an amount with 18 decimals.
  const belowFine = await bybitMinimum(`1.${'9'.repeat(18)}${zeros(18)}1`, `1.${'9'.repeat(18)}`);
  assert.equal(belowFine.error, 'BELOW_DEPOSIT_MINIMUM', JSON.stringify(belowFine));
  // Binance dust (used when no depositMin is published): at or below holds, above plans.
  const binanceDust = async (depositDust, amount) => {
    w.clients.binance.state.networks = { bsc: { depositEnable: true, depositDust } };
    return (await prepare(session, { exchange: 'binance', amount })).answer;
  };
  assert.equal((await binanceDust(`1.${'9'.repeat(39)}`, '2')).status, 'planned');
  assert.equal((await binanceDust(`2.${zeros(40)}`, '2')).error, 'BELOW_DEPOSIT_DUST');
  assert.equal((await binanceDust(`2.${zeros(36)}1`, '2')).error, 'BELOW_DEPOSIT_DUST');
  assert.equal((await binanceDust(`0.5${zeros(36)}`, '2')).status, 'planned');
  assert.equal(await w.hotTxCount(), 0);
});

// Review round 3, D2: only an explicit reverted receipt status is `failed`. A receipt whose status
// is missing or not recognised proves nothing about the transfer: the exchange record decides when
// it lists the hash, else the answer is `unknown` with the hash and the explorer link. On 7fdef90 a
// successful receipt without its `status` field was reported "reverted on-chain; no USDT moved".
test('status: receipt status explicit success / explicit revert / omitted / unrecognised', async (t) => {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const { planId } = answer.plan;
  const sent = await confirm(session, planId);
  assert.equal(sent.answer.status, 'sent', JSON.stringify(sent.answer));
  const { txHash } = sent.answer;
  assert.equal((await w.outgoing()).length, 1);
  const status = async () => body(await session.call('topup_status', { planId }));
  w.proxy.fault = 'receiptStatus';

  w.proxy.receiptStatus = '0x1';
  const success = await status();
  assert.equal(success.status, 'pending', JSON.stringify(success));
  assert.equal(success.onChain.success, true);

  w.proxy.receiptStatus = '0x0';
  const reverted = await status();
  assert.equal(reverted.status, 'failed', JSON.stringify(reverted));
  assert.match(reverted.reason, /reverted/);

  for (const value of [undefined, '0x2', 'success']) {
    w.proxy.receiptStatus = value;
    const before = w.proxy.rewritten;
    w.clients.binance.state.deposits = [];
    const unknown = await status();
    assert.ok(w.proxy.rewritten > before, 'the proxy rewrote the receipt');
    assert.equal(unknown.status, 'unknown', `${value}: ${JSON.stringify(unknown)}`);
    assert.equal(unknown.txHash, txHash);
    assert.equal(unknown.explorer, `https://bscscan.com/tx/${txHash}`);
    assert.equal(unknown.onChain.receiptVisible, true);
    assert.equal(unknown.onChain.success, null);
    assert.match(unknown.message, /status/);
    assert.match(unknown.message, /explorer/);
    assert.doesNotMatch(JSON.stringify(unknown), /reverted|no USDT moved/);
    assert.notEqual(unknown.nothingSent, true);
    w.clients.binance.state.deposits = [binanceDeposit({ txId: txHash, status: 1, amount: '2' })];
    const credited = await status();
    assert.equal(credited.status, 'credited', `${value}: ${JSON.stringify(credited)}`);
    assert.equal(credited.amount, '2');
    assert.equal(credited.txHash, txHash);
  }
  assert.equal(await w.hotTxCount(), 1);
});

// Review round 3, D4: a journal record that fails its integrity check is never signed again, but
// when it holds a transaction (or a state at or after signing) no answer may claim that nothing
// was sent: the damaged record's hash is reported as such, with the payment status unknown. On
// 7fdef90 both topup_confirm and topup_status answered PLAN_CORRUPT with nothingSent: true.
function assertCorruptWithHash(answer, txHash, explorer = 'https://bscscan.com/tx/') {
  assert.equal(answer.error, 'PLAN_CORRUPT', JSON.stringify(answer));
  assert.notEqual(answer.nothingSent, true, JSON.stringify(answer));
  assert.doesNotMatch(JSON.stringify(answer), /nothing was sent|not sent|nothing sent/i);
  assert.equal(answer.status, 'unknown');
  assert.equal(answer.txHash, txHash);
  assert.match(answer.txHashSource, /damaged/);
  // The plan's own explorer when its network passed the checks, else every explorer (decision 13).
  const links = answer.explorer ? [answer.explorer] : Object.values(answer.explorers ?? {});
  assert.ok(links.includes(`${explorer}${txHash}`), JSON.stringify(answer));
  assert.match(answer.message, /unknown/);
}

test('corrupt journal after a broadcast: confirm and status keep the hash, never "nothing sent", never sign', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const { planId } = answer.plan;
  const sent = await confirm(session, planId);
  assert.equal(sent.answer.status, 'sent', JSON.stringify(sent.answer));
  const file = path.join(w.stateDir, 'plans', `${planId}.json`);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  record.plan.hotWalletBalance = '1000000';
  fs.writeFileSync(file, JSON.stringify(record));
  const counter = countSignatures(session);
  for (let i = 0; i < 2; i += 1) {
    assertCorruptWithHash((await confirm(session, planId)).answer, sent.answer.txHash);
    assertCorruptWithHash(body(await session.call('topup_status', { planId })), sent.answer.txHash);
  }
  assert.equal(counter.signs, 0);
  assert.equal(session.cards.length, 1);
  assert.equal((await w.outgoing()).length, 1);
  assert.equal(await w.hotTxCount(), 1);
});

test('corrupt journal while the card is open (post-card re-read): the record holds a transaction -> its hash, never "nothing sent"', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { journal } = session.app;
  const counter = countSignatures(session);
  const otherHash = `0x${'ab'.repeat(32)}`;
  const tx = { raw: '0x02', hash: otherHash, signedAt: new Date().toISOString() };
  // (a) The record turns signed and its plan fails the hash check.
  const first = (await prepare(session, { exchange: 'binance', amount: '2' })).answer.plan.planId;
  w.answers.elicit = () => {
    const record = journal.load(first);
    journal.save({ ...record, state: 'signed', tx, plan: { ...record.plan, hotWalletBalance: '999' } });
    return APPROVE();
  };
  assertCorruptWithHash((await confirm(session, first)).answer, otherHash);
  // (b) The record turns signed with another, self-consistent plan (a different plan hash). (a)'s
  // damaged record holds all signing (decision 13), so the owner first moves it out of plans/.
  fs.mkdirSync(path.join(w.stateDir, 'set-aside'));
  fs.renameSync(
    path.join(w.stateDir, 'plans', `${first}.json`),
    path.join(w.stateDir, 'set-aside', `${first}.json`),
  );
  const second = (await prepare(session, { exchange: 'binance', amount: '2', network: 'arbitrum' })).answer
    .plan.planId;
  w.answers.elicit = () => {
    const record = journal.load(second);
    const plan = { ...record.plan, amount: '3', amountUnits: (3n * UNITS.arbitrum).toString() };
    journal.save({ ...record, state: 'signed', tx, plan: { ...plan, hash: planHash(plan) } });
    return APPROVE();
  };
  assertCorruptWithHash((await confirm(session, second)).answer, otherHash, 'https://arbiscan.io/tx/');
  assert.equal(counter.signs, 0, 'nothing signed');
  assert.equal(await w.hotTxCount('bsc'), 0);
  assert.equal(await w.hotTxCount('arbitrum'), 0);
});

// Review round 3, D3: a fresh session without exchange credentials still reports a journaled
// transfer: the hash, the explorer link and the receipt it observed, with the credential request
// for the exchange credit (the part awaiting verification); never "Nothing was read or sent". On
// 7fdef90 it answered only CREDENTIALS_NEEDED ("Nothing was read or sent"), without the hash.
test('status in a fresh session without exchange credentials: hash, explorer and receipt with the credential request; resume finishes it', async (t) => {
  const w = await world(t);
  const first = await w.open();
  const { answer } = await prepare(first, { exchange: 'bybit', amount: '2' });
  const { planId } = answer.plan;
  const sent = await confirm(first, planId);
  assert.equal(sent.answer.status, 'sent', JSON.stringify(sent.answer));
  const { txHash } = sent.answer;
  await first.close();

  const fresh = await w.open({ withDoppler: false });
  const needed = body(await fresh.call('topup_status', { planId }));
  assert.equal(needed.error, 'CREDENTIALS_NEEDED', JSON.stringify(needed));
  assert.equal(needed.txHash, txHash);
  assert.equal(needed.explorer, `https://bscscan.com/tx/${txHash}`);
  assert.equal(needed.onChain.mined, true);
  assert.equal(needed.onChain.receiptVisible, true);
  assert.equal(needed.onChain.success, true);
  assert.match(needed.onChain.blockNumber, /^\d+$/);
  assert.match(needed.awaiting, /Bybit/);
  assert.match(needed.awaiting, /credit/);
  assert.doesNotMatch(JSON.stringify(needed), /nothing was read or sent|nothing was sent|not sent/i);
  assert.notEqual(needed.nothingSent, true);
  assert.deepEqual(needed.resume, { tool: 'topup_status', arguments: { planId } });
  assert.equal(needed.choiceStep.options[0].id, 'doppler');

  // The owner picks manual entry; the ready answer resumes the same plan's status.
  const manual = needed.choiceStep.options.find((option) => option.id === 'manual').then;
  const submit = async (stepId, file) => body(await fresh.call('fundkit_secret_submit', { stepId, file }));
  // Decision 6: the Doppler Service Token card comes first.
  let reply = await pastTokenCard(body(await fresh.call(manual.tool, manual.arguments)), submit, w.token);
  for (const value of [FAKE_KEYS.BYBIT_APIKEY, FAKE_KEYS.BYBIT_SECRET]) {
    const file = deliverSecret(privateDir(), value);
    reply = body(await fresh.call('fundkit_secret_submit', { stepId: reply.secretStep.stepId, file }));
  }
  assert.equal(reply.status, 'ready', JSON.stringify(reply));
  assert.deepEqual(reply.resume, { tool: 'topup_status', arguments: { planId } });
  const pending = body(await fresh.call(reply.resume.tool, reply.resume.arguments));
  assert.equal(pending.status, 'pending', JSON.stringify(pending));
  assert.equal(pending.txHash, txHash);
  w.clients.bybit.state.deposits = [bybitDeposit({ txID: txHash, status: 3 })];
  const credited = body(await fresh.call(reply.resume.tool, reply.resume.arguments));
  assert.equal(credited.status, 'credited', JSON.stringify(credited));
  assert.equal(credited.txHash, txHash);
  assert.equal(await w.hotTxCount(), 1);
});
