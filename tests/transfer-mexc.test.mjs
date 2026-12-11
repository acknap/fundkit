// Phase B, step 4g: MEXC transfers between SPOT and FUTURES (no client id: a lost answer is matched in the
// transfer history). Real pinned ccxt client, local transport.

import assert from 'node:assert/strict';
import test from 'node:test';
import { answer, lost, transferRig } from './transfer-rig.mjs';
import { transferSession } from './transfer-session.mjs';

const fail = (code, msg) => answer(400, { code, msg });

function routes(extra = {}) {
  const history = [];
  const table = {
    'GET /api/v3/account': { canTrade: true, balances: [{ asset: 'USDT', free: '50.5', locked: '0' }] },
    'GET /api/v1/private/account/asset/USDT': {
      success: true,
      code: 0,
      data: {
        currency: 'USDT',
        positionMargin: 0,
        availableBalance: 12.5,
        cashBalance: 10.25,
        // Not documented and not read (spec v2, decision 2); present so a read of it would show.
        availableCash: '8.5',
        frozenBalance: 0,
        equity: 9,
        unrealized: 0,
        bonus: 0,
      },
    },
    'POST /api/v3/capital/transfer': (request) => {
      const params = { ...request.query, ...(request.body ?? {}) };
      const tranId = `c45d800a47ba4cbc876a5cd2938831${history.length}`;
      history.push({
        tranId,
        clientTranId: null,
        asset: 'USDT',
        amount: params.amount,
        fromAccountType: params.fromAccountType,
        toAccountType: params.toAccountType,
        symbol: null,
        status: 'SUCCESS',
        timestamp: Date.now(),
      });
      return [{ tranId }];
    },
    'GET /api/v3/capital/transfer/tranId': (request) =>
      history.find((row) => row.tranId === request.query.tranId) ?? fail(22222, 'record does not exist'),
    'GET /api/v3/capital/transfer': (request) => ({
      rows: history.filter((row) => row.fromAccountType === request.query.fromAccountType),
      total: history.length,
    }),
    ...extra,
  };
  return { table, history };
}

test('SPOT -> FUTURES with the exact parameters; the transfer read by tranId SUCCESS is done; max is the transferable figure', async () => {
  const rig = await transferRig('mexc', routes().table);
  const context = await rig.adapter.detect();
  assert.deepEqual([context.deposit, context.trading, context.needed], ['SPOT', 'FUTURES', true]);
  const done = await rig.transfer('to_trading', '10');
  assert.equal(done.status, 'done', JSON.stringify(done));
  const [sent] = rig.sent('POST', '/api/v3/capital/transfer');
  assert.deepEqual(
    { from: sent.fromAccountType, to: sent.toAccountType, asset: sent.asset, amount: sent.amount },
    { from: 'SPOT', to: 'FUTURES', asset: 'USDT', amount: '10' },
  );
  const max = await rig.transfer('to_deposit', 'max');
  assert.equal(max.amount, '10.25', JSON.stringify(max));
  assert.equal(rig.sent('POST', '/api/v3/capital/transfer')[1].fromAccountType, 'FUTURES');
  assert.equal((await rig.transfer('to_trading', '50.6')).error, 'TRANSFER_EXCEEDS_AVAILABLE');
});

/** A futures asset answer whose `data` has the given fields (JSON numbers stay numbers on the wire). */
const assetRoute = (data) => ({
  'GET /api/v1/private/account/asset/USDT': { success: true, code: 0, data: { currency: 'USDT', ...data } },
});

test('spec v2: transferable out of FUTURES is the smaller of availableBalance and cashBalance (JSON numbers)', async () => {
  const rig = await transferRig('mexc', routes().table);
  const figure = await rig.adapter.tradingTransferable(await rig.adapter.detect());
  assert.deepEqual(figure, {
    amount: '10.25',
    field: 'the smaller of availableBalance and cashBalance (/api/v1/private/account/asset/USDT)',
  });
  const max = await rig.transfer('to_deposit', 'max');
  assert.equal(max.status, 'done', JSON.stringify(max));
  assert.equal(max.amount, '10.25');
  const [sent] = rig.sent('POST', '/api/v3/capital/transfer');
  assert.deepEqual(
    { from: sent.fromAccountType, to: sent.toAccountType, amount: sent.amount },
    { from: 'FUTURES', to: 'SPOT', amount: '10.25' },
  );

  const smaller = await transferRig(
    'mexc',
    routes(assetRoute({ availableBalance: 3.1, cashBalance: 7 })).table,
  );
  assert.equal((await smaller.adapter.tradingTransferable(await smaller.adapter.detect())).amount, '3.1');
});

test('spec v2: to_deposit above the smaller figure is TRANSFER_EXCEEDS_AVAILABLE; nothing reaches the exchange', async () => {
  const rig = await transferRig(
    'mexc',
    routes(assetRoute({ availableBalance: 12.5, cashBalance: 10.25 })).table,
  );
  const over = await rig.transfer('to_deposit', '11');
  assert.equal(over.error, 'TRANSFER_EXCEEDS_AVAILABLE', JSON.stringify(over));
  assert.equal(over.nothingMoved, true);
  assert.equal(rig.sent('POST', '/api/v3/capital/transfer').length, 0);
});

test('spec v2: both fields are read exactly from their wire text, never through a JS number', async () => {
  // Digits a JS number cannot hold: through Number() this would be 1.1234567890123457.
  const text =
    '{"success":true,"code":0,"data":{"currency":"USDT","availableBalance":1.12345678901234567890,"cashBalance":2}}';
  const rig = await transferRig('mexc', routes({ 'GET /api/v1/private/account/asset/USDT': text }).table);
  const figure = await rig.adapter.tradingTransferable(await rig.adapter.detect());
  assert.equal(figure.amount, '1.12345678901234567890');
});

test('spec v2: an unreadable availableBalance or cashBalance, or availableCash alone, holds; nothing is moved', async () => {
  for (const data of [
    { cashBalance: 10.25 }, // availableBalance missing
    { availableBalance: 12.5 }, // cashBalance missing
    { availableBalance: -1e-7, cashBalance: 10.25 }, // a negative in exponent syntax ("-1e-7"; spec v3 reads 1e-7)
    { availableBalance: 12.5, cashBalance: -1e-7 },
    { availableBalance: -1, cashBalance: 10.25 }, // negative
    { availableBalance: 12.5, cashBalance: -0.5 },
    { availableBalance: '12.5', cashBalance: 10.25 }, // a JSON string where a number is documented
    { availableBalance: 12.5, cashBalance: '10.25' },
    { availableCash: '8.5' }, // the v1 field alone
    { availableCash: 8.5 },
  ]) {
    const rig = await transferRig('mexc', routes(assetRoute(data)).table);
    for (const amount of ['1', 'max']) {
      const held = await rig.transfer('to_deposit', amount);
      assert.equal(held.error, 'TRANSFER_AVAILABLE_UNREADABLE', `${JSON.stringify(data)} ${amount}`);
      assert.equal(held.hold, true);
      assert.equal(held.nothingMoved, true);
    }
    assert.equal(rig.sent('POST', '/api/v3/capital/transfer').length, 0, JSON.stringify(data));
  }
});

test('spec v2: exchange_balances for MEXC shows the smaller of availableBalance and cashBalance', async (t) => {
  const rig = await transferRig('mexc', routes().table);
  const { call } = await transferSession(t, { clients: { mexc: rig.client } });
  const balances = await call('exchange_balances', { exchange: 'mexc' });
  assert.deepEqual(
    [balances.deposit.account, balances.deposit.availableUSDT, balances.trading.account],
    ['SPOT', '50.5', 'FUTURES'],
  );
  assert.equal(balances.trading.transferableUSDT, '10.25', JSON.stringify(balances));
  assert.equal(
    balances.trading.field,
    'the smaller of availableBalance and cashBalance (/api/v1/private/account/asset/USDT)',
  );
  assert.equal(rig.sent('POST', '/api/v3/capital/transfer').length, 0);
});

test('documented refusals (401 SPOT_TRANSFER_WRITE, 10101), pending 10200; undocumented or lost is unknown', async () => {
  const rig = await transferRig('mexc', routes().table);
  rig.routes['POST /api/v3/capital/transfer'] = fail(401, 'No authority');
  const permission = await rig.transfer('to_trading', '1');
  assert.equal(permission.error, 'TRANSFER_PERMISSION_MISSING');
  assert.equal(permission.permission, 'SPOT_TRANSFER_WRITE');
  rig.routes['POST /api/v3/capital/transfer'] = fail(10101, 'Insufficient balance');
  assert.equal((await rig.transfer('to_trading', '1')).nothingMoved, true);
  rig.routes['POST /api/v3/capital/transfer'] = fail(10200, 'transfer operation processing');
  assert.equal((await rig.transfer('to_trading', '1')).status, 'pending');
  for (const handler of [fail(77777, 'new'), lost]) {
    rig.routes['POST /api/v3/capital/transfer'] = handler;
    const unknown = await rig.transfer('to_trading', '1');
    assert.equal(unknown.status, 'unknown');
    assert.doesNotMatch(unknown.message, /[Nn]othing (was )?moved/);
  }
});

test('a lost response is matched by direction, amount and time; none or two candidates stay unknown; status never sends', async () => {
  const { table, history } = routes();
  const rig = await transferRig('mexc', table);
  rig.routes['POST /api/v3/capital/transfer'] = lost;
  const unknown = await rig.transfer('to_trading', '7');
  assert.equal((await rig.status(unknown.transferId)).status, 'unknown');
  history.push({
    tranId: 'h1',
    asset: 'USDT',
    amount: '7',
    fromAccountType: 'SPOT',
    toAccountType: 'FUTURES',
    status: 'SUCCESS',
    timestamp: Date.now() + 1,
  });
  const done = await rig.status(unknown.transferId);
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.exchangeId, 'h1');
  const twice = await rig.transfer('to_trading', '6');
  history.push({
    tranId: 'h2',
    asset: 'USDT',
    amount: '6',
    fromAccountType: 'SPOT',
    toAccountType: 'FUTURES',
    status: 'SUCCESS',
    timestamp: Date.now() + 1,
  });
  history.push({
    tranId: 'h3',
    asset: 'USDT',
    amount: '6',
    fromAccountType: 'SPOT',
    toAccountType: 'FUTURES',
    status: 'SUCCESS',
    timestamp: Date.now() + 2,
  });
  assert.equal((await rig.status(twice.transferId)).status, 'unknown');
  // A record another journaled transfer holds is no candidate.
  const third = await rig.transfer('to_trading', '7');
  history.push({
    tranId: 'h4',
    asset: 'USDT',
    amount: '7',
    fromAccountType: 'SPOT',
    toAccountType: 'FUTURES',
    status: 'SUCCESS',
    timestamp: Date.now() + 1,
  });
  const resolved = await rig.status(third.transferId);
  assert.equal(resolved.status, 'done');
  assert.equal(resolved.exchangeId, 'h4');
  assert.equal(rig.sent('POST', '/api/v3/capital/transfer').length, 3);
});

// Repair round 1 (decision 6): a history row is a transfer's evidence only when it cannot belong to another
// journaled transfer. A row carrying another transfer's tranId is that transfer's; a transfer without a tranId
// of that direction and amount that may have moved and is not resolved yet may own any matching row.
const moved = (history, tranId, ms) =>
  history.push({
    tranId,
    asset: 'USDT',
    amount: '2',
    fromAccountType: 'SPOT',
    toAccountType: 'FUTURES',
    status: 'SUCCESS',
    timestamp: ms,
  });

test('reverse order: a lost transfer, then an identical one accepted (tranId) but not listed, then its row: the lost one is not done', async () => {
  const { table, history } = routes();
  const rig = await transferRig('mexc', table);
  rig.routes['POST /api/v3/capital/transfer'] = lost;
  const first = await rig.transfer('to_trading', '2');
  rig.routes['POST /api/v3/capital/transfer'] = () => [{ tranId: 'm-late' }];
  const second = await rig.transfer('to_trading', '2');
  assert.equal(second.status, 'unknown', JSON.stringify(second));
  moved(history, 'm-late', Date.now());
  const status = await rig.status(first.transferId);
  assert.equal(status.status, 'unknown', JSON.stringify(status));
  assert.doesNotMatch(status.message, /[Nn]othing (was )?moved/);
  assert.equal((await rig.status(second.transferId)).status, 'done');
  assert.equal((await rig.status(first.transferId)).status, 'unknown');
});

test('reverse order, both answers lost, one row: neither is done (the row may be either one)', async () => {
  const { table, history } = routes();
  const rig = await transferRig('mexc', table);
  rig.routes['POST /api/v3/capital/transfer'] = lost;
  const first = await rig.transfer('to_trading', '2');
  const second = await rig.transfer('to_trading', '2');
  moved(history, 'm-one', Date.now());
  const status = await rig.status(first.transferId);
  assert.equal(status.status, 'unknown', JSON.stringify(status));
  assert.match(status.message, /may own/);
  assert.equal((await rig.status(second.transferId)).status, 'unknown');
});

test('two moves, two transfers: both are done, on distinct rows (the later one accepted, or its answer lost too)', async () => {
  for (const laterLost of [false, true]) {
    const { table, history } = routes();
    const rig = await transferRig('mexc', table);
    rig.routes['POST /api/v3/capital/transfer'] = () => {
      moved(history, 'm-early', Date.now() - 300_000);
      throw new TypeError('fetch failed: socket hang up');
    };
    const first = await rig.transfer('to_trading', '2', { now: () => Date.now() - 600_000 });
    rig.routes['POST /api/v3/capital/transfer'] = laterLost ? lost : () => [{ tranId: 'm-late' }];
    const second = await rig.transfer('to_trading', '2');
    assert.equal(second.status, 'unknown', JSON.stringify(second));
    moved(history, 'm-late', Date.now());
    const status = await rig.status(first.transferId);
    assert.equal(status.status, 'done', `${laterLost}: ${JSON.stringify(status)}`);
    assert.equal(status.exchangeId, 'm-early');
    const later = await rig.status(second.transferId);
    assert.equal(later.status, 'done', `${laterLost}: ${JSON.stringify(later)}`);
    assert.equal(later.exchangeId, 'm-late');
  }
});
