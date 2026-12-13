// Automatic transfer to the trading account after a top-up (spec "KuCoin spot, Binance unlock", version 1).
// Decision 1: topup_prepare's thenToTrading defaults to true; false makes a plan without it, and a plan
// journaled without it (as every build before this one wrote a plan with thenToTrading false) is confirmed and
// resolved without a transfer.

import assert from 'node:assert/strict';
import test from 'node:test';
import { Journal } from '../src/journal.mjs';
import { okxDeposit, okxRoutes } from './exchange-fakes.mjs';
import { body, FAKE_KEYS } from './helpers.mjs';
import { wiredVenue } from './wired.mjs';
import { world } from './world.mjs';

async function okxWorld(t) {
  const state = {};
  const okx = await wiredVenue('okx', okxRoutes(state), { password: FAKE_KEYS.OKX_PASSWORD });
  okx.client.enableRateLimit = false;
  const w = await world(t, { balance: '20', exchangeClients: { okx: okx.client } });
  const transfers = () =>
    okx.requests.filter((r) => r.method === 'POST' && r.path === '/api/v5/asset/transfer');
  return { state, okx, w, transfers };
}

test('decision 1: topup_prepare without thenToTrading plans the automatic transfer (plan and card); false plans none', async (t) => {
  const { w } = await okxWorld(t);
  const session = await w.open();
  const call = async (name, args) => body(await session.call(name, args));

  const planned = await call('topup_prepare', { exchange: 'okx', amount: '2' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  assert.deepEqual(planned.plan.thenToTrading, {
    account: '18',
    mode: 'acctLv-2',
    depositAccount: '6',
    depositCreditsTrading: false,
  });
  const sent = await call('topup_confirm', { planId: planned.plan.planId });
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  assert.match(
    session.cards.at(-1).message,
    /^Then: move the credited USDT to the OKX trading account \(18\)$/m,
  );

  const plain = await call('topup_prepare', { exchange: 'okx', amount: '2', thenToTrading: false });
  assert.equal(plain.status, 'planned', JSON.stringify(plain));
  assert.equal(Object.hasOwn(plain.plan, 'thenToTrading'), false);
  const plainSent = await call('topup_confirm', { planId: plain.plan.planId });
  assert.equal(plainSent.status, 'sent', JSON.stringify(plainSent));
  assert.doesNotMatch(session.cards.at(-1).message, /Then:/);
});

test('decision 1: a plan journaled without thenToTrading is confirmed and resolved without a transfer', async (t) => {
  const { state, w, transfers } = await okxWorld(t);
  const session = await w.open();
  const call = async (name, args) => body(await session.call(name, args));
  const legacy = await call('topup_prepare', { exchange: 'okx', amount: '2', thenToTrading: false });
  assert.equal(legacy.status, 'planned', JSON.stringify(legacy));
  // The record as journaled holds no thenToTrading field: what an earlier build wrote for thenToTrading false.
  const journaled = new Journal(w.stateDir).read(legacy.plan.planId);
  assert.equal(Object.hasOwn(journaled.record.plan, 'thenToTrading'), false);
  await session.close();

  // Another process (this build) confirms and resolves it.
  const restarted = await w.open();
  const sent = body(await restarted.call('topup_confirm', { planId: legacy.plan.planId }));
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  state.okxDeposits.push(okxDeposit(sent.txHash));
  const credited = body(await restarted.call('topup_status', { planId: legacy.plan.planId }));
  assert.equal(credited.status, 'credited', JSON.stringify(credited));
  assert.equal(credited.then, undefined);
  assert.equal(transfers().length, 0);
});
