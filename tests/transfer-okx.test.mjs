// Phase B, step 4c: OKX transfers between the funding (6) and trading (18) accounts in every acctLv, with a
// clientId and the transfer-state read, on a real pinned ccxt client with a local transport.

import assert from 'node:assert/strict';
import test from 'node:test';
import { lost, transferRig } from './transfer-rig.mjs';

const ok = (data) => ({ code: '0', msg: '', data });
const fail = (code, msg) => ({ code, msg, data: [] });

function routes(extra = {}) {
  const transfers = [];
  const table = {
    'GET /api/v5/account/config': ok([
      { uid: '1', acctLv: '2', posMode: 'net_mode', perm: 'read_only,trade' },
    ]),
    'GET /api/v5/asset/balances': ok([
      { availBal: '37.11827078', bal: '37.11827078', ccy: 'USDT', frozenBal: '0' },
    ]),
    'GET /api/v5/account/max-withdrawal': ok([
      { ccy: 'USDT', maxWd: '124', maxWdEx: '125', spotOffsetMaxWd: '', spotOffsetMaxWdEx: '' },
    ]),
    'POST /api/v5/asset/transfer': (request) => {
      const transId = String(754147 + transfers.length);
      transfers.push({ ...request.body, transId, state: 'success' });
      return ok([
        {
          transId,
          ccy: 'USDT',
          clientId: request.body.clientId,
          from: request.body.from,
          amt: request.body.amt,
          to: request.body.to,
        },
      ]);
    },
    'GET /api/v5/asset/transfer-state': (request) =>
      ok(
        transfers
          .filter((row) => row.clientId === request.query.clientId)
          .map((row) => ({
            amt: row.amt,
            ccy: 'USDT',
            clientId: row.clientId,
            from: row.from,
            to: row.to,
            state: row.state,
            transId: row.transId,
            type: '0',
            subAcct: '',
          })),
      ),
    ...extra,
  };
  return { table, transfers };
}

test('every acctLv: 6 -> 18 with clientId, the exact body; transfer-state success is done; max is maxWd', async () => {
  for (const acctLv of ['1', '2', '3', '4']) {
    const { table } = routes({ 'GET /api/v5/account/config': ok([{ acctLv }]) });
    const rig = await transferRig('okx', table);
    const context = await rig.adapter.detect();
    assert.deepEqual([context.deposit, context.trading, context.needed], ['6', '18', true]);
    const done = await rig.transfer('to_trading', '1.5');
    assert.equal(done.status, 'done', JSON.stringify(done));
    assert.equal(done.exchangeId, '754147');
    const [sent] = rig.sent('POST', '/api/v5/asset/transfer');
    assert.match(sent.clientId, /^[0-9a-f]{32}$/);
    assert.deepEqual(
      { ccy: sent.ccy, amt: sent.amt, from: sent.from, to: sent.to, type: sent.type },
      { ccy: 'USDT', amt: '1.5', from: '6', to: '18', type: '0' },
    );
    const max = await rig.transfer('to_deposit', 'max');
    assert.equal(max.amount, '124');
    assert.deepEqual(
      [rig.sent('POST', '/api/v5/asset/transfer')[1].from, rig.sent('POST', '/api/v5/asset/transfer')[1].to],
      ['18', '6'],
    );
  }
});

test('no USDT row in the funding balance is zero (OKX lists only balances above 0); unknown acctLv holds', async () => {
  const empty = await transferRig('okx', routes({ 'GET /api/v5/asset/balances': ok([]) }).table);
  assert.equal((await empty.transfer('to_trading', '1')).error, 'TRANSFER_EXCEEDS_AVAILABLE');
  for (const config of [
    ok([{ acctLv: '9' }]),
    ok([{ acctLv: 2 }]),
    ok([]),
    fail('50120', "This API key doesn't have permission to use this function"),
  ]) {
    const rig = await transferRig('okx', routes({ 'GET /api/v5/account/config': config }).table);
    assert.equal(
      (await rig.transfer('to_trading', '1')).error,
      'ACCOUNT_MODE_UNKNOWN',
      JSON.stringify(config),
    );
    assert.equal(rig.sent('POST', '/api/v5/asset/transfer').length, 0);
  }
  const rig = await transferRig('okx', routes().table);
  assert.equal((await rig.transfer('to_deposit', '124.1')).error, 'TRANSFER_EXCEEDS_AVAILABLE');
  assert.equal(rig.sent('POST', '/api/v5/asset/transfer').length, 0);
});

test('documented refusals and pending: 50120 (Trade), 58350, 58124, state pending/failed; undocumented or lost is unknown', async () => {
  const { table, transfers } = routes();
  const rig = await transferRig('okx', table);
  rig.routes['POST /api/v5/asset/transfer'] = fail(
    '50120',
    "This API key doesn't have permission to use this function",
  );
  const permission = await rig.transfer('to_trading', '1');
  assert.equal(permission.error, 'TRANSFER_PERMISSION_MISSING');
  assert.equal(permission.permission, 'Trade');
  rig.routes['POST /api/v5/asset/transfer'] = fail('58350', 'Insufficient balance.');
  const balance = await rig.transfer('to_trading', '1');
  assert.equal(balance.status, 'refused');
  assert.equal(balance.nothingMoved, true);
  rig.routes['POST /api/v5/asset/transfer'] = fail(
    '58124',
    'Your transfer is being processed, transfer id:1.',
  );
  assert.equal((await rig.transfer('to_trading', '1')).status, 'pending');
  rig.routes['POST /api/v5/asset/transfer'] = routes().table['POST /api/v5/asset/transfer'];
  rig.routes['GET /api/v5/asset/transfer-state'] = ok([
    { state: 'pending', clientId: 'x', transId: '1', amt: '1', ccy: 'USDT', from: '6', to: '18' },
  ]);
  // transfer-state rows must carry this transfer's clientId; a foreign row is not evidence.
  assert.equal((await rig.transfer('to_trading', '1')).status, 'unknown');
  rig.routes['GET /api/v5/asset/transfer-state'] = (request) =>
    ok([
      {
        state: 'failed',
        clientId: request.query.clientId,
        transId: '2',
        amt: '1',
        ccy: 'USDT',
        from: '6',
        to: '18',
      },
    ]);
  const failed = await rig.transfer('to_trading', '1');
  assert.equal(failed.status, 'refused');
  for (const handler of [fail('59999', 'new'), fail('50004', 'API endpoint request timeout.'), lost]) {
    rig.routes['POST /api/v5/asset/transfer'] = handler;
    const unknown = await rig.transfer('to_trading', '1');
    assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
    assert.doesNotMatch(unknown.message, /[Nn]othing (was )?moved/);
  }
  assert.ok(transfers.length >= 0);
});

test('a lost response is resolved by clientId through transfer-state; a status call never sends', async () => {
  const { table, transfers } = routes();
  const rig = await transferRig('okx', table);
  let taken;
  rig.routes['POST /api/v5/asset/transfer'] = (request) => {
    taken = request.body;
    throw new TypeError('fetch failed');
  };
  const unknown = await rig.transfer('to_trading', '3');
  assert.equal(unknown.status, 'unknown');
  assert.equal((await rig.status(unknown.transferId)).status, 'unknown');
  transfers.push({ ...taken, transId: '9', state: 'success' });
  const done = await rig.status(unknown.transferId);
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.exchangeId, '9');
  assert.equal(rig.sent('POST', '/api/v5/asset/transfer').length, 1);
});
