// End-to-end top-ups against local anvil chains with the mock USDT, fake exchange clients, a fake
// Doppler (serving the known test key to the real signer process) and a fake elicitation client.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { encodeAbiParameters, keccak256 } from 'viem';
import { NETWORKS } from '../src/networks.mjs';
import { planHash } from '../src/plan.mjs';
import { installUsdt, startAnvil } from './anvil.mjs';
import {
  binanceDeposit,
  bybitDeposit,
  DEPOSIT_ADDRESS,
  fakeBinanceClient,
  fakeBybitClient,
} from './fakes.mjs';
import {
  body,
  connect,
  deliverSecret,
  FAKE_KEYS,
  privateDir,
  startFakeDoppler,
  TEST_KEY,
  TEST_KEY_ADDRESS,
  testToken,
} from './helpers.mjs';

const UNITS = { bsc: 10n ** 18n, arbitrum: 10n ** 6n };
const APPROVE = () => ({ action: 'accept', content: { decision: 'approve' } });

/** A JSON-RPC proxy in front of anvil that forwards eth_sendRawTransaction and then drops the answer. */
async function droppingProxy(target) {
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', async () => {
      const upstream = await fetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: data,
      });
      const text = await upstream.text();
      if (data.includes('eth_sendRawTransaction')) {
        req.socket.destroy();
        return;
      }
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(text);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

/**
 * One test world: anvil chains (bsc 56, arbitrum 42161) with the mock USDT, the hot wallet funded
 * with `balance` USDT, fake exchanges and Doppler, a state directory, and a connected server.
 */
async function world(
  t,
  {
    balance = '10',
    usdtDecimals = {},
    elicit = APPROVE,
    binance = {},
    bybit = {},
    dropBroadcast = false,
  } = {},
) {
  const chains = {};
  for (const key of ['bsc', 'arbitrum']) {
    const network = NETWORKS[key];
    const anvil = await startAnvil({ chainId: network.chainId });
    t.after(() => anvil.stop());
    const usdt = await installUsdt(anvil, network, { decimals: usdtDecimals[key] ?? network.decimals });
    const [whole, fraction = ''] = balance.split('.');
    const decimals = usdtDecimals[key] ?? network.decimals;
    await usdt.mint(TEST_KEY_ADDRESS, BigInt(whole + fraction.padEnd(decimals, '0')));
    chains[key] = { anvil, usdt, network };
  }
  const proxy = dropBroadcast ? await droppingProxy(chains.bsc.anvil.url) : null;
  if (proxy) t.after(() => proxy.close());
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { ...FAKE_KEYS, HOT_WALLET_PRIVATE_KEY: TEST_KEY },
  });
  t.after(() => doppler.close());
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-state-'));
  const clients = { binance: fakeBinanceClient(binance), bybit: fakeBybitClient(bybit) };
  const clock = { offsetMs: 0 };
  const env = {
    PATH: process.env.PATH,
    FUNDKIT_DOPPLER_API: doppler.url,
    FUNDKIT_STATE_DIR: stateDir,
    FUNDKIT_RPC_BSC: proxy?.url ?? chains.bsc.anvil.url,
    FUNDKIT_RPC_ARBITRUM: chains.arbitrum.anvil.url,
  };
  const logs = [];
  const answers = { elicit };
  const open = async ({ withDoppler = true, elicitation = true } = {}) => {
    const session = await connect(
      {
        env,
        makeExchangeClient: async (exchange) => clients[exchange],
        now: () => Date.now() + clock.offsetMs,
        write: (line) => logs.push(line),
      },
      { elicit: elicitation ? (params) => answers.elicit(params) : null },
    );
    t.after(() => session.close());
    if (withDoppler) {
      const started = body(
        await session.call('fundkit_credentials', { provider: 'doppler', exchanges: ['binance', 'bybit'] }),
      );
      const file = deliverSecret(privateDir(), token);
      const ready = body(
        await session.call('fundkit_secret_submit', { stepId: started.secretStep.stepId, file }),
      );
      assert.equal(ready.status, 'ready', JSON.stringify(ready));
      assert.equal(ready.hotWallet, TEST_KEY_ADDRESS);
    }
    return session;
  };
  const hotTxCount = async (key = 'bsc') =>
    chains[key].anvil.client.getTransactionCount({ address: TEST_KEY_ADDRESS });
  const outgoing = async (key = 'bsc') =>
    (await chains[key].usdt.transfers()).filter((event) => event.args.from === TEST_KEY_ADDRESS);
  return { chains, clients, clock, open, stateDir, hotTxCount, outgoing, logs, answers, doppler, token };
}

async function prepare(session, args) {
  const result = await session.call('topup_prepare', args);
  return { result, answer: body(result) };
}

async function confirm(session, planId) {
  const result = await session.call('topup_confirm', { planId });
  return { result, answer: body(result) };
}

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

test('gas failure: USDT but no native coin -> not sent, in plain words', async (t) => {
  const w = await world(t);
  const session = await w.open();
  await w.chains.bsc.anvil.client.setBalance({ address: TEST_KEY_ADDRESS, value: 0n });
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const failed = await confirm(session, answer.plan.planId);
  assert.equal(failed.result.isError, true);
  assert.match(failed.answer.error, /^(GAS_ESTIMATE_FAILED|BROADCAST_REJECTED|INSUFFICIENT_GAS)$/);
  assert.match(failed.answer.message, /not sent/i);
  assert.match(failed.answer.message, /BNB/);
  assert.equal(await w.hotTxCount(), 0);
  assert.equal((await w.outgoing()).length, 0);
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

test('without elicitation support the client gets a refusal and nothing is sent', async (t) => {
  const w = await world(t);
  const session = await w.open({ elicitation: false });
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  const refused = await confirm(session, answer.plan.planId);
  assert.equal(refused.answer.error, 'ELICITATION_UNSUPPORTED');
  assert.equal(await w.hotTxCount(), 0);
});

test('credentials: no exchange keys -> CREDENTIALS_NEEDED with resume; manual keys without Doppler -> hold', async (t) => {
  const w = await world(t);
  const session = await w.open({ withDoppler: false });
  const args = { exchange: 'binance', amount: '2' };
  const needed = await prepare(session, args);
  assert.equal(needed.answer.error, 'CREDENTIALS_NEEDED');
  assert.deepEqual(needed.answer.resume, { tool: 'topup_prepare', arguments: args });
  assert.equal(needed.answer.choiceStep.options[0].id, 'doppler');
  let reply = body(await session.call('fundkit_credentials', { provider: 'manual', exchanges: ['binance'] }));
  for (const value of [FAKE_KEYS.BINANCE_APIKEY, FAKE_KEYS.BINANCE_SECRET]) {
    const file = deliverSecret(privateDir(), value);
    reply = body(await session.call('fundkit_secret_submit', { stepId: reply.secretStep.stepId, file }));
  }
  assert.equal(reply.status, 'ready');
  const locked = await prepare(session, args);
  assert.equal(locked.answer.error, 'HOT_WALLET_LOCKED');
  assert.match(locked.answer.message, /Doppler/);
  assert.equal(locked.answer.then.tool, 'fundkit_credentials');
});
