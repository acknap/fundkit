// Repair round 2, finding F1 (owner live check on e7a5e80): a real Bitget Classic account answers GET
// /api/v3/account/settings with the msg "You are in Classic Account mode, and the Unified Account API is not
// supported at this time", not with code 25245. Bitget's error-code pages (UTA and Classic, read 2026-12-11)
// list no code for this msg, so fundkit recognises it by its exact msg with a non-success code. The code in
// these fakes (40084) is the one a third-party report gives; it is not documented and not relied on.
// Every other unreadable or unlisted answer still holds ACCOUNT_MODE_UNKNOWN, and the hold names the
// exchange's own code next to its text.

import assert from 'node:assert/strict';
import test from 'node:test';
import { NETWORKS } from '../src/networks.mjs';
import { body, FAKE_KEYS } from './helpers.mjs';
import { answer, transferRig } from './transfer-rig.mjs';
import { transferSession } from './transfer-session.mjs';
import { ADDRESS, wiredVenue } from './wired.mjs';
import { world } from './world.mjs';

const { bsc, arbitrum } = NETWORKS;
const CLASSIC_MSG =
  'You are in Classic Account mode, and the Unified Account API is not supported at this time';
const ok = (data) => ({ code: '00000', msg: 'success', requestTime: Date.now(), data });
const fail = (code, msg) => answer(400, { code, msg, requestTime: Date.now(), data: null });
const CLASSIC = fail('40084', CLASSIC_MSG);

function transferRoutes() {
  const records = [];
  return {
    'GET /api/v3/account/settings': CLASSIC,
    'GET /api/v2/spot/account/assets': ok([{ coin: 'USDT', available: '15.5', frozen: '0', locked: '0' }]),
    'GET /api/v2/mix/account/account': ok({ marginCoin: 'USDT', available: '9', maxTransferOut: '7.25' }),
    'POST /api/v2/spot/wallet/transfer': (request) => {
      const transferId = String(1000 + records.length);
      records.push({
        coin: 'USDT',
        status: 'Successful',
        fromType: request.body.fromType,
        toType: request.body.toType,
        size: request.body.amount,
        ts: String(Date.now()),
        clientOid: request.body.clientOid,
        transferId,
      });
      return ok({ transferId, clientOid: request.body.clientOid });
    },
    'GET /api/v2/spot/account/transferRecords': (request) =>
      ok(records.filter((row) => row.fromType === request.query.fromType)),
  };
}

test('F1: the Classic msg from the v3 settings is Classic; exchange_balances shows it', async (t) => {
  const rig = await transferRig('bitget', transferRoutes());
  const { call } = await transferSession(t, { clients: { bitget: rig.client } });
  const balances = await call('exchange_balances', { exchange: 'bitget' });
  assert.equal(balances.mode, 'classic', JSON.stringify(balances));
  assert.deepEqual(
    [balances.deposit.account, balances.deposit.availableUSDT, balances.trading.account],
    ['spot', '15.5', 'usdt_futures'],
  );
  assert.equal(balances.trading.transferableUSDT, '7.25');
  assert.equal(balances.transferNeeded, true);
});

test('F1: Classic by msg: to_trading and to_deposit of 1 USDT go to the v2 Classic endpoints', async () => {
  const rig = await transferRig('bitget', transferRoutes());
  const up = await rig.transfer('to_trading', '1');
  assert.equal(up.status, 'done', JSON.stringify(up));
  const down = await rig.transfer('to_deposit', '1');
  assert.equal(down.status, 'done', JSON.stringify(down));
  assert.deepEqual(
    rig.sent('POST', '/api/v2/spot/wallet/transfer').map((row) => [row.fromType, row.toType, row.amount]),
    [
      ['spot', 'usdt_futures', '1'],
      ['usdt_futures', 'spot', '1'],
    ],
  );
  assert.equal(rig.sent('POST', '/api/v3/account/transfer').length, 0);
});

test('F1: any other msg with that code stays ACCOUNT_MODE_UNKNOWN; the hold names the code', async () => {
  for (const [settings, code] of [
    [fail('40084', `${CLASSIC_MSG}.`), '40084'],
    [fail('40084', 'You are in Unified Account mode'), '40084'],
    [fail('40014', 'Incorrect permissions'), '40014'],
  ]) {
    const rig = await transferRig('bitget', {
      ...transferRoutes(),
      'GET /api/v3/account/settings': settings,
    });
    const held = await rig.transfer('to_trading', '1');
    assert.equal(held.error, 'ACCOUNT_MODE_UNKNOWN', JSON.stringify(held));
    assert.match(held.message, new RegExp(`code ${code}: `), held.message);
    assert.equal(rig.requests.filter((request) => request.method === 'POST').length, 0);
  }
});

test('F1: every exchange names its own error code next to its text when the mode read fails', async () => {
  const cases = [
    [
      'bitget',
      'GET /api/v3/account/settings',
      fail('40014', 'Incorrect permissions'),
      'code 40014: Incorrect permissions',
    ],
    [
      'kucoin',
      'GET /api/ua/v2/account/mode',
      answer(400, { code: '400007', msg: 'Access Denied' }),
      'code 400007: Access Denied',
    ],
    [
      'okx',
      'GET /api/v5/account/config',
      answer(400, { code: '50113', msg: 'Invalid Sign', data: [] }),
      'code 50113: Invalid Sign',
    ],
    [
      'bybit',
      'GET /v5/account/info',
      { retCode: 10005, retMsg: 'Permission denied', result: {}, time: 1 },
      'code 10005: Permission denied',
    ],
    [
      'gate',
      'GET /api/v4/unified/unified_mode',
      answer(403, { label: 'FORBIDDEN', message: 'Not allowed' }),
      'code FORBIDDEN: Not allowed',
    ],
    [
      'binance',
      'GET /sapi/v1/portfolio/account',
      answer(400, { code: -2015, msg: 'Invalid API-key' }),
      '-2015',
    ],
  ];
  for (const [exchange, route, handler, expected] of cases) {
    const rig = await transferRig(exchange, { [route]: handler });
    const held = await rig.transfer('to_trading', '1');
    assert.equal(held.error, 'ACCOUNT_MODE_UNKNOWN', `${exchange} ${JSON.stringify(held)}`);
    assert.ok(held.message.includes(expected), `${exchange}: ${held.message}`);
  }
});

function chain(network) {
  return {
    chain: network.ids.bitget,
    needTag: 'false',
    rechargeable: 'true',
    minDepositAmount: '0.01',
    contractAddress: network.usdt.toLowerCase(),
  };
}

test('F1: a Bitget Classic top-up (Classic msg on the v3 settings) is planned on v2 and ends credited', async (t) => {
  const records = [];
  const bitget = await wiredVenue(
    'bitget',
    {
      'GET /api/v2/spot/public/coins': ok([{ coin: 'USDT', chains: [chain(bsc), chain(arbitrum)] }]),
      'GET /api/v3/account/settings': CLASSIC,
      'GET /api/v2/spot/wallet/deposit-address': (request) =>
        ok({ address: ADDRESS, chain: request.query.chain, coin: 'USDT', tag: '', url: '' }),
      'GET /api/v2/spot/wallet/deposit-records': () => ok(records),
    },
    { password: FAKE_KEYS.BITGET_PASSWORD },
  );
  bitget.client.enableRateLimit = false;
  const w = await world(t, { balance: '20', exchangeClients: { bitget: bitget.client } });
  const session = await w.open();
  const call = async (name, args) => body(await session.call(name, args));
  const planned = await call('topup_prepare', { exchange: 'bitget', amount: '2' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  assert.match(planned.plan.depositAddress.source, /\/api\/v2\/spot\/wallet\/deposit-address/);
  const sent = await call('topup_confirm', { planId: planned.plan.planId });
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  records.push({
    orderId: '900',
    tradeId: sent.txHash,
    coin: 'USDT',
    type: 'deposit',
    size: '2',
    status: 'success',
    toAddress: ADDRESS,
    dest: 'on_chain',
    chain: 'BEP20',
    cTime: String(Date.now()),
    uTime: String(Date.now()),
  });
  const credited = await call('topup_status', { planId: planned.plan.planId });
  assert.equal(credited.status, 'credited', JSON.stringify(credited));
  assert.equal(credited.amount, '2');
  assert.ok(
    !bitget.requests.some((request) => request.path.startsWith('/api/v3/account/deposit')),
    'no v3 deposit endpoint in a Classic account',
  );
});
