// Automatic transfer to the trading account after a top-up (spec "KuCoin spot, Binance unlock", version 1).
// Decision 1: topup_prepare's thenToTrading defaults to true; false makes a plan without it, and a plan
// journaled without it (as every build before this one wrote a plan with thenToTrading false) is confirmed and
// resolved without a transfer.

import assert from 'node:assert/strict';
import test from 'node:test';
import { Journal } from '../src/journal.mjs';
import { kucoinDeposit, kucoinRoutes, okxDeposit, okxRoutes } from './exchange-fakes.mjs';
import { binanceDeposit } from './fakes.mjs';
import { body, FAKE_KEYS } from './helpers.mjs';
import { answer, transferRig } from './transfer-rig.mjs';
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

// Decision 2: KuCoin Classic moves the credited amount from the account the address's `to` names.
async function kucoinWorld(t, to) {
  const state = { kucoinTo: to };
  const kucoin = await wiredVenue('kucoin', kucoinRoutes(state), { password: FAKE_KEYS.KUCOIN_PASSWORD });
  kucoin.client.enableRateLimit = false;
  const w = await world(t, { balance: '20', exchangeClients: { kucoin: kucoin.client } });
  const session = await w.open();
  const call = async (name, args) => body(await session.call(name, args));
  /** Prepare (default plan), confirm, credit `amount` and read topup_status. */
  const credit = async (amount) => {
    const planned = await call('topup_prepare', { exchange: 'kucoin', amount: '2' });
    assert.equal(planned.status, 'planned', JSON.stringify(planned));
    const sent = await call('topup_confirm', { planId: planned.plan.planId });
    assert.equal(sent.status, 'sent', JSON.stringify(sent));
    state.kucoinDeposits.push(kucoinDeposit(sent.txHash, { amount }));
    const credited = await call('topup_status', { planId: planned.plan.planId });
    assert.equal(credited.status, 'credited', JSON.stringify(credited));
    return { planned, credited };
  };
  const reads = (type) =>
    kucoin.requests.filter((r) => r.path === '/api/v1/accounts' && r.query.type === type);
  return { state, kucoin, call, credit, reads };
}

for (const to of ['TRADE', 'trade']) {
  test(`decision 2: KuCoin Classic address to ${to}: the credited amount moves TRADE -> CONTRACT; MAIN is not touched`, async (t) => {
    const { state, call, credit, reads } = await kucoinWorld(t, to);
    const { planned, credited } = await credit('1.98000000');
    assert.equal(planned.plan.thenToTrading.depositAccount, to);
    assert.equal(planned.plan.thenToTrading.depositCreditsTrading, false);
    assert.equal(credited.then.status, 'done', JSON.stringify(credited.then));
    assert.deepEqual([credited.then.from, credited.then.to], ['TRADE', 'CONTRACT']);
    assert.equal(credited.then.amount, '1.98');
    assert.equal(state.kucoinTransfers.length, 1);
    const [request] = state.kucoinTransfers;
    assert.deepEqual(
      [request.fromAccountType, request.toAccountType, request.amount, request.type],
      ['TRADE', 'CONTRACT', '1.98', 'INTERNAL'],
    );
    // The figure read is TRADE's available amount, never MAIN's.
    assert.equal(reads('trade').length, 1);
    assert.equal(reads('main').length, 0);
    // exchange_transfer_status resolves it from the TRADE ledger row.
    const status = await call('exchange_transfer_status', { transferId: credited.then.transferId });
    assert.equal(status.status, 'done', JSON.stringify(status));
    assert.match(status.message, /from TRADE to CONTRACT/);
  });
}

test('decision 2: KuCoin Classic address to MAIN: MAIN -> CONTRACT as before', async (t) => {
  const { state, credit, reads } = await kucoinWorld(t, 'MAIN');
  const { credited } = await credit('1.00000000');
  assert.equal(credited.then.status, 'done', JSON.stringify(credited.then));
  assert.deepEqual([credited.then.from, credited.then.to], ['MAIN', 'CONTRACT']);
  assert.deepEqual(
    state.kucoinTransfers.map((r) => [r.fromAccountType, r.toAccountType, r.amount]),
    [['MAIN', 'CONTRACT', '1']],
  );
  assert.equal(reads('main').length, 1);
  assert.equal(reads('trade').length, 0);
});

test('decision 2: KuCoin Classic address to CONTRACT: no transfer is needed, nothing sent', async (t) => {
  const { state, credit } = await kucoinWorld(t, 'CONTRACT');
  const { planned, credited } = await credit('1.00000000');
  assert.equal(planned.plan.thenToTrading.depositCreditsTrading, true);
  assert.equal(credited.then.status, 'notNeeded', JSON.stringify(credited.then));
  assert.equal(state.kucoinTransfers.length, 0);
});

for (const to of ['MARGIN', undefined]) {
  test(`decision 2: KuCoin Classic address to ${to ?? '(missing)'}: held TRANSFER_SOURCE_UNKNOWN, nothing sent, never again`, async (t) => {
    const { state, call, credit } = await kucoinWorld(t, to);
    if (to === undefined) delete state.kucoinTo;
    const { planned, credited } = await credit('1.00000000');
    assert.equal(planned.plan.thenToTrading.depositAccount, to ?? null);
    assert.equal(credited.then.status, 'refused', JSON.stringify(credited.then));
    assert.equal(credited.then.error, 'TRANSFER_SOURCE_UNKNOWN');
    assert.equal(credited.then.nothingMoved, true);
    assert.equal(state.kucoinTransfers.length, 0);
    const again = await call('topup_status', { planId: planned.plan.planId });
    assert.equal(again.then.error, 'TRANSFER_SOURCE_UNKNOWN');
    assert.equal(state.kucoinTransfers.length, 0);
  });
}

// Decision 4: while Binance's deposit status is 6 (credited but cannot withdraw), topup_status answers credited
// with the unlock note, and the automatic transfer waits: nothing sent, nothing journaled. Status 1 sends it.
test('decision 4: a Binance deposit at status 6 is credited with the unlock note; the transfer waits, then status 1 sends it', async (t) => {
  const w = await world(t, { balance: '20' });
  const binance = w.clients.binance;
  const session = await w.open();
  const call = async (name, args) => body(await session.call(name, args));
  const planned = await call('topup_prepare', { exchange: 'binance', amount: '2' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  assert.equal(planned.plan.thenToTrading.account, 'UMFUTURE');
  const sent = await call('topup_confirm', { planId: planned.plan.planId });
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  const journal = new Journal(w.stateDir);
  const transferId = `tr-${planned.plan.planId.slice(3)}`;
  const transferCalls = () => binance.calls.filter(([name]) => name === 'sapiPostAssetTransfer');

  binance.state.deposits = [binanceDeposit({ txId: sent.txHash, status: 6, amount: '1.99' })];
  for (let i = 0; i < 2; i += 1) {
    const locked = await call('topup_status', { planId: planned.plan.planId });
    assert.equal(locked.status, 'credited', JSON.stringify(locked));
    assert.equal(locked.amount, '1.99');
    assert.equal(locked.depositLocked, true);
    assert.match(locked.message, /Binance has not unlocked this deposit yet/);
    assert.equal(locked.then.status, 'waitingUnlock', JSON.stringify(locked.then));
    assert.equal(locked.then.nothingMoved, true);
    assert.match(locked.then.message, /waits until Binance unlocks the deposit/);
    assert.equal(transferCalls().length, 0);
    assert.equal(journal.readTransfer(transferId), null);
    assert.deepEqual(journal.listTransfers(), []);
  }

  binance.state.deposits = [binanceDeposit({ txId: sent.txHash, status: 1, amount: '1.99' })];
  const unlocked = await call('topup_status', { planId: planned.plan.planId });
  assert.equal(unlocked.status, 'credited', JSON.stringify(unlocked));
  assert.equal(Object.hasOwn(unlocked, 'depositLocked'), false);
  assert.equal(Object.hasOwn(unlocked, 'message'), false);
  assert.equal(unlocked.then.status, 'done', JSON.stringify(unlocked.then));
  assert.equal(unlocked.then.transferId, transferId);
  assert.deepEqual(
    [unlocked.then.from, unlocked.then.to, unlocked.then.amount],
    ['MAIN', 'UMFUTURE', '1.99'],
  );
  assert.deepEqual(
    transferCalls().map(([, params]) => [params.type, params.amount]),
    [['MAIN_UMFUTURE', '1.99']],
  );
  const again = await call('topup_status', { planId: planned.plan.planId });
  assert.equal(again.then.status, 'done');
  assert.equal(transferCalls().length, 1);
});

test('decision 4: a Binance transfer code CODES does not list stays unknown and quotes Binance msg', async (t) => {
  const w = await world(t, { balance: '20' });
  const binance = w.clients.binance;
  const session = await w.open();
  const call = async (name, args) => body(await session.call(name, args));
  const planned = await call('topup_prepare', { exchange: 'binance', amount: '2' });
  const sent = await call('topup_confirm', { planId: planned.plan.planId });
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  binance.state.transferError = {
    message: 'binance {"code":331020,"msg":"Transfer is not allowed for now."}',
  };
  binance.state.deposits = [binanceDeposit({ txId: sent.txHash, status: 1, amount: '2' })];
  const credited = await call('topup_status', { planId: planned.plan.planId });
  assert.equal(credited.then.status, 'unknown', JSON.stringify(credited.then));
  assert.equal(credited.then.exchangeCode, '331020');
  assert.equal(
    credited.then.exchangeText,
    'Binance answered the undocumented code 331020: "Transfer is not allowed for now."',
  );
  assert.doesNotMatch(credited.then.message, /[Nn]othing (was )?moved/);
});

test('decision 4: on the wire (real ccxt), an undocumented Binance transfer code is unknown with msg quoted; status keeps it unknown', async () => {
  const table = {
    'GET /sapi/v1/portfolio/account': answer(400, {
      code: -21001,
      msg: 'Request ID is not a Portfolio Margin Account.',
    }),
    'POST /sapi/v3/asset/getUserAsset': [{ asset: 'USDT', free: '10', locked: '0', freeze: '0' }],
    'POST /sapi/v1/asset/transfer': answer(400, { code: 331020, msg: 'Transfer is not allowed for now.' }),
    'GET /sapi/v1/asset/transfer': { total: 0, rows: [] },
  };
  const rig = await transferRig('binance', table);
  const sent = await rig.transfer('to_trading', '2');
  assert.equal(sent.status, 'unknown', JSON.stringify(sent));
  assert.equal(sent.exchangeCode, '331020');
  assert.equal(
    sent.exchangeText,
    'Binance answered the undocumented code 331020: "Transfer is not allowed for now."',
  );
  assert.doesNotMatch(sent.message, /[Nn]othing (was )?moved/);
  // A msg that is not a JSON string is not quoted.
  rig.routes['POST /sapi/v1/asset/transfer'] = answer(400, { code: 331020, msg: 7 });
  const plain = await rig.transfer('to_trading', '1');
  assert.equal(plain.exchangeText, 'Binance answered the undocumented code 331020');
  // A documented code is unchanged (its own text, no quoted msg).
  rig.routes['POST /sapi/v1/asset/transfer'] = answer(400, { code: -5002, msg: 'something else' });
  const refused = await rig.transfer('to_trading', '1');
  assert.equal(refused.status, 'refused');
  assert.equal(refused.exchangeText, 'ASSET_ASSET_NOT_ENOUGH: You have insufficient balance.');
  const status = await rig.status(sent.transferId);
  assert.equal(status.status, 'unknown', JSON.stringify(status));
  assert.equal(rig.sent('POST', '/sapi/v1/asset/transfer').length, 3);
});
