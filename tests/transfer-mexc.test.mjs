// Phase B, step 4g: MEXC transfers between SPOT and FUTURES (no client id: a lost answer is matched in the
// transfer history). Real pinned ccxt client, local transport.

import assert from 'node:assert/strict';
import test from 'node:test';
import { answer, lost, transferRig } from './transfer-rig.mjs';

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
        availableBalance: 9,
        cashBalance: 9,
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

test('SPOT -> FUTURES with the exact parameters; the transfer read by tranId SUCCESS is done; max is availableCash', async () => {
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
  assert.equal(max.amount, '8.5', JSON.stringify(max));
  assert.equal(rig.sent('POST', '/api/v3/capital/transfer')[1].fromAccountType, 'FUTURES');
  assert.equal((await rig.transfer('to_trading', '50.6')).error, 'TRANSFER_EXCEEDS_AVAILABLE');
});

test('availableCash as a JSON number (MEXC documents the futures asset fields as numbers) holds; nothing is sent', async () => {
  for (const data of [
    { currency: 'USDT', availableCash: 8.5 },
    { currency: 'USDT', cashBalance: '9' },
  ]) {
    const rig = await transferRig(
      'mexc',
      routes({ 'GET /api/v1/private/account/asset/USDT': { success: true, code: 0, data } }).table,
    );
    const held = await rig.transfer('to_deposit', '1');
    assert.equal(held.error, 'TRANSFER_AVAILABLE_UNREADABLE', JSON.stringify(data));
    assert.equal(rig.sent('POST', '/api/v3/capital/transfer').length, 0);
  }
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
