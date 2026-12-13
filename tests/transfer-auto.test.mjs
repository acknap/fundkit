// Phase B, step 6 (decision 7, criterion 2): topup_prepare's thenToTrading is part of the plan hash and shows
// on the card; on the first final credit topup_status creates exactly one transfer for the plan (its id
// derived from the plan id, its amount the credited amount); repeated calls and an MCP restart create no other;
// a deposit to the trading account, a credit without an amount and a provisional credit create none.

import assert from 'node:assert/strict';
import test from 'node:test';
import { cardText } from '../src/card.mjs';
import { NETWORKS } from '../src/networks.mjs';
import { buildPlan, planHash } from '../src/plan.mjs';
import { kucoinDeposit, kucoinRoutes, okxDeposit, okxRoutes } from './exchange-fakes.mjs';
import { body, FAKE_KEYS } from './helpers.mjs';
import { wiredVenue } from './wired.mjs';
import { world } from './world.mjs';

function samplePlan(thenToTrading) {
  return buildPlan({
    exchange: 'okx',
    exchangeLabel: 'OKX',
    network: NETWORKS.arbitrum,
    hotWallet: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    deposit: { address: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', source: 'x', readAt: 'y' },
    amount: '2',
    amountUnits: 2_000_000n,
    balance: '10',
    gas: { symbol: 'ETH', balance: '1', estimatedFee: '0.001', enough: true },
    minimum: { known: false, value: null, field: 'f' },
    thenToTrading,
    now: Date.now(),
  });
}

test('thenToTrading is part of the plan hash and the card shows the Then line; false leaves the plan as before', () => {
  const then = { account: '18', mode: 'acctLv-2', depositAccount: '6', depositCreditsTrading: false };
  const plan = samplePlan(then);
  assert.deepEqual(plan.thenToTrading, then);
  const without = { ...plan };
  delete without.thenToTrading;
  assert.notEqual(planHash(without), plan.hash);
  assert.equal(planHash({ ...plan, thenToTrading: { ...then, account: '6' } }) === plan.hash, false);
  assert.ok(
    cardText(plan).split('\n').includes('Then: move the credited USDT to the OKX trading account (18)'),
  );
  const plain = samplePlan(null);
  assert.equal(Object.hasOwn(plain, 'thenToTrading'), false);
  assert.doesNotMatch(cardText(plain), /Then:/);
});

test('one automatic transfer per plan: OKX credited -> one transfer of the credited amount; repeats and a restart add none', async (t) => {
  const state = {};
  const okx = await wiredVenue('okx', okxRoutes(state), { password: FAKE_KEYS.OKX_PASSWORD });
  okx.client.enableRateLimit = false;
  const kucoin = await wiredVenue('kucoin', kucoinRoutes(state), { password: FAKE_KEYS.KUCOIN_PASSWORD });
  kucoin.client.enableRateLimit = false;
  const w = await world(t, { balance: '20', exchangeClients: { okx: okx.client, kucoin: kucoin.client } });
  const session = await w.open();
  const call = async (name, args) => body(await session.call(name, args));
  const transfers = () =>
    okx.requests.filter((r) => r.method === 'POST' && r.path === '/api/v5/asset/transfer');

  // A plan with thenToTrading: the card names the trading account.
  const planned = await call('topup_prepare', { exchange: 'okx', amount: '2', thenToTrading: true });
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
  // Not credited yet: no transfer.
  const pending = await call('topup_status', { planId: planned.plan.planId });
  assert.notEqual(pending.status, 'credited');
  assert.equal(pending.then, undefined);
  assert.equal(transfers().length, 0);
  state.okxDeposits.push(okxDeposit(sent.txHash, { amt: '1.98' }));
  const credited = await call('topup_status', { planId: planned.plan.planId });
  assert.equal(credited.status, 'credited', JSON.stringify(credited));
  assert.equal(credited.then.status, 'done', JSON.stringify(credited.then));
  assert.equal(credited.then.transferId, `tr-${planned.plan.planId.slice(3)}`);
  assert.equal(credited.then.amount, '1.98');
  assert.equal(transfers().length, 1);
  assert.deepEqual(
    [transfers()[0].body.amt, transfers()[0].body.from, transfers()[0].body.to],
    ['1.98', '6', '18'],
  );
  // Repeated calls and an MCP restart report the same transfer and send nothing more.
  const again = await call('topup_status', { planId: planned.plan.planId });
  assert.equal(again.then.transferId, credited.then.transferId);
  assert.equal(again.then.status, 'done');
  await session.close();
  const restarted = await w.open();
  const after = body(await restarted.call('topup_status', { planId: planned.plan.planId }));
  assert.equal(after.then.transferId, credited.then.transferId);
  assert.equal(transfers().length, 1);
  const status = body(
    await restarted.call('exchange_transfer_status', { transferId: credited.then.transferId }),
  );
  assert.equal(status.status, 'done');
  assert.equal(status.planId, planned.plan.planId);

  // The deposit address credits the trading account (OKX `to` 18): notNeeded, no transfer.
  state.okxTo = '18';
  const direct = body(
    await restarted.call('topup_prepare', { exchange: 'okx', amount: '2', thenToTrading: true }),
  );
  assert.equal(direct.plan.thenToTrading.depositCreditsTrading, true);
  const directSent = body(await restarted.call('topup_confirm', { planId: direct.plan.planId }));
  state.okxDeposits.push(okxDeposit(directSent.txHash));
  const directStatus = body(await restarted.call('topup_status', { planId: direct.plan.planId }));
  assert.equal(directStatus.then.status, 'notNeeded', JSON.stringify(directStatus.then));
  state.okxTo = '6';

  // A credit without an amount: no transfer, a note.
  const noAmount = body(
    await restarted.call('topup_prepare', { exchange: 'okx', amount: '2', thenToTrading: true }),
  );
  const noAmountSent = body(await restarted.call('topup_confirm', { planId: noAmount.plan.planId }));
  const row = okxDeposit(noAmountSent.txHash);
  delete row.amt;
  state.okxDeposits.push(row);
  const noAmountStatus = body(await restarted.call('topup_status', { planId: noAmount.plan.planId }));
  assert.equal(noAmountStatus.status, 'credited');
  assert.equal(noAmountStatus.then.status, 'noAmount');
  assert.match(noAmountStatus.then.note, /no automatic transfer/);

  // thenToTrading false: the answer is as before (no `then`), no transfer.
  const plain = body(
    await restarted.call('topup_prepare', { exchange: 'okx', amount: '2', thenToTrading: false }),
  );
  assert.equal(Object.hasOwn(plain.plan, 'thenToTrading'), false);
  const plainSent = body(await restarted.call('topup_confirm', { planId: plain.plan.planId }));
  state.okxDeposits.push(okxDeposit(plainSent.txHash));
  const plainStatus = body(await restarted.call('topup_status', { planId: plain.plan.planId }));
  assert.equal(plainStatus.status, 'credited');
  assert.equal(plainStatus.then, undefined);
  assert.equal(transfers().length, 1);

  // KuCoin PRE_SUCCESS (provisional) starts nothing; the final SUCCESS starts the one transfer.
  const kc = body(
    await restarted.call('topup_prepare', { exchange: 'kucoin', amount: '1', thenToTrading: true }),
  );
  assert.equal(kc.status, 'planned', JSON.stringify(kc));
  assert.equal(kc.plan.thenToTrading.account, 'CONTRACT');
  const kcSent = body(await restarted.call('topup_confirm', { planId: kc.plan.planId }));
  state.kucoinDeposits.push(kucoinDeposit(kcSent.txHash, { status: 'PRE_SUCCESS' }));
  const provisional = body(await restarted.call('topup_status', { planId: kc.plan.planId }));
  assert.equal(provisional.status, 'pending', JSON.stringify(provisional));
  assert.equal(provisional.then, undefined);
  assert.equal(state.kucoinTransfers.length, 0);
  state.kucoinDeposits[0].status = 'SUCCESS';
  const final = body(await restarted.call('topup_status', { planId: kc.plan.planId }));
  assert.equal(final.then.status, 'done', JSON.stringify(final.then));
  assert.equal(state.kucoinTransfers.length, 1);
  assert.equal(state.kucoinTransfers[0].amount, '1');
});

for (const listedAtSend of [true, false]) {
  test(`repair round 1: an automatic KuCoin transfer that never moved is not done after a manual identical one moved (its ledger row listed ${listedAtSend ? 'at its send' : 'after its send'}); never both done`, async (t) => {
    const state = {};
    const routes = kucoinRoutes(state);
    const transferRoute = routes['POST /api/v3/accounts/universal-transfer'];
    const ledgerRoute = routes['GET /api/v1/accounts/ledgers'];
    const kucoin = await wiredVenue('kucoin', routes, { password: FAKE_KEYS.KUCOIN_PASSWORD });
    kucoin.client.enableRateLimit = false;
    const w = await world(t, { balance: '20', exchangeClients: { kucoin: kucoin.client } });
    const session = await w.open();
    const call = async (name, args) => body(await session.call(name, args));

    const planned = await call('topup_prepare', { exchange: 'kucoin', amount: '2', thenToTrading: true });
    assert.equal(planned.status, 'planned', JSON.stringify(planned));
    const sent = await call('topup_confirm', { planId: planned.plan.planId });
    assert.equal(sent.status, 'sent', JSON.stringify(sent));
    state.kucoinDeposits.push(kucoinDeposit(sent.txHash, { amount: '2.00000000' }));
    // The automatic transfer's request never arrives: nothing moved, the outcome is unknown.
    routes['POST /api/v3/accounts/universal-transfer'] = () => {
      throw new TypeError('fetch failed: socket hang up');
    };
    const credited = await call('topup_status', { planId: planned.plan.planId });
    assert.equal(credited.status, 'credited', JSON.stringify(credited));
    assert.equal(credited.then.status, 'unknown', JSON.stringify(credited.then));
    assert.equal(state.kucoinTransfers.length, 0);
    // The owner moves the same amount by hand; KuCoin accepts it. Its ledger row is listed at once, or only
    // after the send (reverse order: the automatic transfer is resolved first).
    routes['POST /api/v3/accounts/universal-transfer'] = transferRoute;
    if (!listedAtSend) {
      routes['GET /api/v1/accounts/ledgers'] = (request) =>
        ledgerRoute({ ...request, query: { ...request.query, direction: 'none' } });
    }
    const manual = await call('exchange_transfer', {
      exchange: 'kucoin',
      direction: 'to_trading',
      amount: '2',
    });
    assert.notEqual(manual.status, 'done', JSON.stringify(manual));
    assert.equal(state.kucoinTransfers.length, 1);
    routes['GET /api/v1/accounts/ledgers'] = ledgerRoute;
    // The one ledger row may be either transfer's: the automatic one is not done, and neither is the manual one.
    const again = await call('topup_status', { planId: planned.plan.planId });
    assert.equal(again.then.transferId, credited.then.transferId);
    assert.equal(again.then.status, 'unknown', JSON.stringify(again.then));
    assert.doesNotMatch(again.then.message, /[Nn]othing (was )?moved/);
    const manualStatus = body(
      await session.call('exchange_transfer_status', { transferId: manual.transferId }),
    );
    assert.equal(manualStatus.status, 'unknown', JSON.stringify(manualStatus));
    const auto = body(
      await session.call('exchange_transfer_status', { transferId: credited.then.transferId }),
    );
    assert.equal(auto.status, 'unknown', JSON.stringify(auto));
    assert.equal(state.kucoinTransfers.length, 1);
  });
}
