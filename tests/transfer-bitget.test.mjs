// Phase B, step 4e: Bitget transfers in the Classic account (spot <-> usdt_futures, v2) and the unified
// trading account (spot/funding <-> uta, v3, allowBorrow=no). Real pinned ccxt client, local transport.

import assert from 'node:assert/strict';
import test from 'node:test';
import { answer, lost, transferRig } from './transfer-rig.mjs';

const ok = (data) => ({ code: '00000', msg: 'success', requestTime: Date.now(), data });
const fail = (code, msg) => answer(400, { code, msg, requestTime: Date.now(), data: null });
const CLASSIC = fail('25245', 'The account is not the unified account mode');

function routes(extra = {}) {
  const records = [];
  const table = {
    'GET /api/v3/account/settings': CLASSIC,
    'GET /api/v2/spot/account/assets': ok([
      { coin: 'USDT', available: '15.5', frozen: '0', locked: '0', limitAvailable: '0', uTime: '1' },
    ]),
    'GET /api/v2/mix/account/account': ok({
      marginCoin: 'USDT',
      available: '9',
      maxTransferOut: '7.25',
      accountEquity: '9',
    }),
    'POST /api/v2/spot/wallet/transfer': (request) => {
      const transferId = String(1000 + records.length);
      records.push({
        coin: 'USDT',
        status: 'Successful',
        toType: request.body.toType,
        fromType: request.body.fromType,
        size: request.body.amount,
        ts: String(Date.now()),
        clientOid: request.body.clientOid,
        transferId,
      });
      return ok({ transferId, clientOid: request.body.clientOid });
    },
    'GET /api/v2/spot/account/transferRecords': (request) =>
      ok(records.filter((row) => !request.query.fromType || row.fromType === request.query.fromType)),
    'GET /api/v3/account/funding-assets': ok([{ coin: 'USDT', balance: '30', available: '30', frozen: '0' }]),
    'GET /api/v3/account/max-transferable': ok({
      coin: 'USDT',
      maxTransfer: '12.5',
      borrowMaxTransfer: '20',
    }),
    'POST /api/v3/account/transfer': (request) => {
      const transferId = String(2000 + records.length);
      records.push({
        transferId,
        fromType: request.body.fromType,
        toType: request.body.toType,
        amount: request.body.amount,
        coin: 'USDT',
        status: 'Successful',
        clientOid: request.body.clientOid,
        createdTime: String(Date.now()),
      });
      return ok({ transferId, clientOid: request.body.clientOid });
    },
    'GET /api/v3/account/sub-transfer-record': (request) =>
      ok({ list: records.filter((row) => row.clientOid === request.query.clientOid), cursor: '' }),
    ...extra,
  };
  return { table, records };
}

const UTA = {
  'GET /api/v3/account/settings': ok({ uid: '1', accountMode: 'unified', accountLevel: 'advanced' }),
};

test('Classic (25245 from the v3 settings): spot -> usdt_futures with clientOid; transferRecords Successful is done', async () => {
  const rig = await transferRig('bitget', routes().table);
  const context = await rig.adapter.detect();
  assert.deepEqual([context.mode, context.deposit, context.trading], ['classic', 'spot', 'usdt_futures']);
  const done = await rig.transfer('to_trading', '2');
  assert.equal(done.status, 'done', JSON.stringify(done));
  const [sent] = rig.sent('POST', '/api/v2/spot/wallet/transfer');
  assert.deepEqual(
    {
      fromType: sent.fromType,
      toType: sent.toType,
      amount: sent.amount,
      coin: sent.coin,
      clientOid: sent.clientOid,
    },
    { fromType: 'spot', toType: 'usdt_futures', amount: '2', coin: 'USDT', clientOid: done.transferId },
  );
  const max = await rig.transfer('to_deposit', 'max');
  assert.equal(max.amount, '7.25', JSON.stringify(max));
  assert.equal(rig.sent('POST', '/api/v2/spot/wallet/transfer')[1].fromType, 'usdt_futures');
  assert.equal((await rig.transfer('to_trading', '15.6')).error, 'TRANSFER_EXCEEDS_AVAILABLE');
});

test('UTA: spot (funding) -> uta with allowBorrow=no and clientOid; max is maxTransfer; resolved by clientOid', async () => {
  const rig = await transferRig('bitget', routes(UTA).table);
  const context = await rig.adapter.detect();
  assert.deepEqual([context.mode, context.deposit, context.trading], ['uta', 'spot', 'uta']);
  const done = await rig.transfer('to_trading', '30');
  assert.equal(done.status, 'done', JSON.stringify(done));
  const [sent] = rig.sent('POST', '/api/v3/account/transfer');
  assert.deepEqual(sent, {
    fromType: 'spot',
    toType: 'uta',
    amount: '30',
    coin: 'USDT',
    allowBorrow: 'no',
    clientOid: done.transferId,
  });
  const max = await rig.transfer('to_deposit', 'max');
  assert.equal(max.amount, '12.5');
  assert.equal(rig.sent('POST', '/api/v3/account/transfer')[1].fromType, 'uta');
});

test('any other accountMode, or an unreadable answer: ACCOUNT_MODE_UNKNOWN, nothing sent', async () => {
  for (const settings of [
    ok({ accountMode: 'hybrid' }),
    ok({ accountMode: 'upgrading' }),
    ok({}),
    fail('40014', 'Incorrect permissions'),
    lost,
  ]) {
    const rig = await transferRig('bitget', routes({ 'GET /api/v3/account/settings': settings }).table);
    assert.equal((await rig.transfer('to_trading', '1')).error, 'ACCOUNT_MODE_UNKNOWN');
    assert.equal(rig.requests.filter((request) => request.method === 'POST').length, 0);
  }
});

test('documented refusals (Classic 40014 Transfer, 43012; UTA 25620/49311 UTA mgt, 25202), pending, unknown', async () => {
  const classic = await transferRig('bitget', routes().table);
  classic.routes['POST /api/v2/spot/wallet/transfer'] = fail('40014', 'Incorrect permissions');
  const permission = await classic.transfer('to_trading', '1');
  assert.equal(permission.error, 'TRANSFER_PERMISSION_MISSING');
  assert.equal(permission.permission, 'Transfer');
  classic.routes['POST /api/v2/spot/wallet/transfer'] = fail('43012', 'Insufficient balance');
  assert.equal((await classic.transfer('to_trading', '1')).nothingMoved, true);
  classic.routes['POST /api/v2/spot/wallet/transfer'] = fail('43137', 'Transfer in progress');
  assert.equal((await classic.transfer('to_trading', '1')).status, 'pending');
  for (const handler of [fail('43118', 'clientOrderId duplicate'), fail('99999', 'new'), lost]) {
    classic.routes['POST /api/v2/spot/wallet/transfer'] = handler;
    const unknown = await classic.transfer('to_trading', '1');
    assert.equal(unknown.status, 'unknown');
    assert.doesNotMatch(unknown.message, /[Nn]othing (was )?moved/);
  }
  const uta = await transferRig('bitget', routes(UTA).table);
  for (const code of ['25620', '49311']) {
    uta.routes['POST /api/v3/account/transfer'] = fail(code, 'permission denied');
    const denied = await uta.transfer('to_trading', '1');
    assert.equal(denied.error, 'TRANSFER_PERMISSION_MISSING');
    assert.equal(denied.permission, 'UTA mgt. (read & write)');
  }
  uta.routes['POST /api/v3/account/transfer'] = fail('25202', 'Insufficient balance');
  assert.equal((await uta.transfer('to_trading', '1')).status, 'refused');
  uta.routes['GET /api/v3/account/sub-transfer-record'] = (request) =>
    ok({
      list: [
        {
          clientOid: request.query.clientOid,
          status: 'Processing',
          transferId: '1',
          amount: '1',
          coin: 'USDT',
        },
      ],
    });
  uta.routes['POST /api/v3/account/transfer'] = (request) =>
    ok({ transferId: '5', clientOid: request.body.clientOid });
  assert.equal((await uta.transfer('to_trading', '1')).status, 'pending');
});

test('a lost response is resolved by clientOid in both modes; no record stays unknown; status never sends', async () => {
  for (const [extra, post, path] of [
    [{}, 'POST /api/v2/spot/wallet/transfer', '/api/v2/spot/wallet/transfer'],
    [UTA, 'POST /api/v3/account/transfer', '/api/v3/account/transfer'],
  ]) {
    const { table, records } = routes(extra);
    const rig = await transferRig('bitget', table);
    let taken;
    rig.routes[post] = (request) => {
      taken = request.body;
      throw new TypeError('fetch failed');
    };
    const unknown = await rig.transfer('to_trading', '1');
    assert.equal(unknown.status, 'unknown');
    assert.equal((await rig.status(unknown.transferId)).status, 'unknown');
    records.push({
      coin: 'USDT',
      status: 'Successful',
      fromType: taken.fromType,
      toType: taken.toType,
      size: taken.amount,
      amount: taken.amount,
      clientOid: taken.clientOid,
      transferId: '77',
      ts: String(Date.now()),
    });
    const done = await rig.status(unknown.transferId);
    assert.equal(done.status, 'done', JSON.stringify(done));
    assert.equal(rig.sent('POST', path).length, 1);
  }
});
