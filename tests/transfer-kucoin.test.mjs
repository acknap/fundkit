// Phase B, step 4f: KuCoin transfers in the Classic account (MAIN <-> CONTRACT, maxWithdrawAmount read
// exactly from its JSON-number wire text) and the unified account (FUNDING <-> UNIFIED over /api/ua/v2 with
// fundkit's own request signing). Real pinned ccxt client, local transport.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { answer, lost, transferRig } from './transfer-rig.mjs';

const ok = (data) => ({ code: '200000', data });
const fail = (code, msg) => answer(400, { code, msg });
const SECRET = 's'.repeat(24);
const PASSWORD = 'p'.repeat(12);

function routes(extra = {}) {
  const ledger = [];
  const uaLedger = [];
  const table = {
    'GET /api/ua/v2/account/mode': ok({
      selfAccountMode: 'CLASSIC',
      unifiedSubAccount: [],
      classicSubAccount: [],
    }),
    'GET /api/v1/accounts': ok([
      { id: 'a1', currency: 'USDT', type: 'main', balance: '40', available: '40', holds: '0' },
    ]),
    'GET /api/v1/account-overview': `{"code":"200000","data":{"currency":"USDT","accountEquity":9,"availableBalance":9,"maxWithdrawAmount":6.12345678,"riskRatio":0}}`,
    'POST /api/v3/accounts/universal-transfer': (request) => {
      const out = request.body.fromAccountType === 'MAIN';
      ledger.push({
        id: `l${ledger.length}`,
        currency: 'USDT',
        amount: request.body.amount,
        fee: '0',
        accountType: 'MAIN',
        bizType: 'Transfer',
        direction: out ? 'out' : 'in',
        createdAt: Date.now(),
        context: '',
      });
      return ok({ orderId: `o${ledger.length}` });
    },
    'GET /api/v1/accounts/ledgers': (request) =>
      ok({
        currentPage: 1,
        pageSize: 500,
        totalNum: ledger.length,
        totalPage: 1,
        items: ledger.filter((row) => row.direction === request.query.direction),
      }),
    'GET /api/ua/v2/account/transfer-quota': (request) =>
      ok({
        accountType: request.query.accountType,
        currency: 'USDT',
        transferable: request.query.accountType === 'FUNDING' ? '25' : '11.5',
      }),
    'POST /api/ua/v2/account/transfer': (request) => {
      const out = request.body.fromAccountType === 'FUNDING';
      uaLedger.push({
        id: `u${uaLedger.length}`,
        currency: 'USDT',
        amount: request.body.amount,
        fee: '0',
        accountType: 'FUNDING',
        businessType: 'Transfer',
        direction: out ? 'OUT' : 'IN',
        ts: Date.now() * 1_000_000,
        remark: '',
      });
      return ok({ orderId: `u${uaLedger.length}`, clientOid: request.body.clientOid });
    },
    'GET /api/ua/v2/account/ledger': (request) =>
      ok({ lastId: null, items: uaLedger.filter((row) => row.direction === request.query.direction) }),
    ...extra,
  };
  return { table, ledger, uaLedger };
}

const UNIFIED = {
  'GET /api/ua/v2/account/mode': ok({
    selfAccountMode: 'UNIFIED',
    unifiedSubAccount: [],
    classicSubAccount: [],
  }),
};

test('Classic: MAIN -> CONTRACT universal transfer with clientOid; maxWithdrawAmount read exactly; ledger match is done', async () => {
  const rig = await transferRig('kucoin', routes().table);
  const context = await rig.adapter.detect();
  assert.deepEqual([context.mode, context.deposit, context.trading], ['classic', 'MAIN', 'CONTRACT']);
  const done = await rig.transfer('to_trading', '5');
  assert.equal(done.status, 'done', JSON.stringify(done));
  const [sent] = rig.sent('POST', '/api/v3/accounts/universal-transfer');
  assert.deepEqual(sent, {
    clientOid: done.transferId.slice(3),
    type: 'INTERNAL',
    currency: 'USDT',
    amount: '5',
    fromAccountType: 'MAIN',
    toAccountType: 'CONTRACT',
  });
  const max = await rig.transfer('to_deposit', 'max');
  assert.equal(max.amount, '6.12345678', JSON.stringify(max));
  assert.equal(max.status, 'done');
  assert.equal(rig.sent('POST', '/api/v3/accounts/universal-transfer')[1].fromAccountType, 'CONTRACT');
});

test('Classic: a maxWithdrawAmount that is not plain decimal syntax holds; nothing is sent', async () => {
  for (const text of ['1e-7', '-1', 'null', '"x"']) {
    const rig = await transferRig(
      'kucoin',
      routes({
        'GET /api/v1/account-overview': `{"code":"200000","data":{"currency":"USDT","maxWithdrawAmount":${text}}}`,
      }).table,
    );
    const held = await rig.transfer('to_deposit', '1');
    assert.equal(held.error, 'TRANSFER_AVAILABLE_UNREADABLE', text);
    assert.equal(rig.sent('POST', '/api/v3/accounts/universal-transfer').length, 0);
  }
});

test('UTA: FUNDING -> UNIFIED over /api/ua/v2, signed by fundkit (KuCoin v2 key signature); transfer-quota limits', async () => {
  const rig = await transferRig('kucoin', routes(UNIFIED).table);
  const context = await rig.adapter.detect();
  assert.deepEqual([context.mode, context.deposit, context.trading], ['uta', 'FUNDING', 'UNIFIED']);
  const done = await rig.transfer('to_trading', '25');
  assert.equal(done.status, 'done', JSON.stringify(done));
  const [sent] = rig.sent('POST', '/api/ua/v2/account/transfer');
  assert.deepEqual(sent, {
    clientOid: done.transferId.slice(3),
    transferType: 'INTERNAL',
    currency: 'USDT',
    amount: '25',
    fromAccountType: 'FUNDING',
    toAccountType: 'UNIFIED',
  });
  assert.equal((await rig.transfer('to_deposit', '11.6')).error, 'TRANSFER_EXCEEDS_AVAILABLE');
  assert.equal((await rig.transfer('to_deposit', 'max')).amount, '11.5');
  // The signature of each /api/ua/v2 request is KuCoin's: base64 HMAC-SHA256 of timestamp + method + path + body.
  const signed = rig.requests.filter((request) => request.path.startsWith('/api/ua/v2/'));
  assert.ok(signed.length >= 5);
  for (const request of signed) {
    assert.equal(request.headers['KC-API-KEY-VERSION'], '2');
    const query = new URLSearchParams(request.query).toString();
    const pathname = query ? `${request.path}?${query}` : request.path;
    const payload = `${request.headers['KC-API-TIMESTAMP']}${request.method}${pathname}${request.rawBody ?? ''}`;
    assert.equal(
      request.headers['KC-API-SIGN'],
      crypto.createHmac('sha256', SECRET).update(payload).digest('base64'),
    );
    assert.equal(
      request.headers['KC-API-PASSPHRASE'],
      crypto.createHmac('sha256', SECRET).update(PASSWORD).digest('base64'),
    );
  }
});

test('mode: anything but CLASSIC or UNIFIED, or an unreadable answer, is ACCOUNT_MODE_UNKNOWN', async () => {
  for (const mode of [ok({ selfAccountMode: 'HYBRID' }), ok({}), fail('400007', 'Access Denied'), lost]) {
    const rig = await transferRig('kucoin', routes({ 'GET /api/ua/v2/account/mode': mode }).table);
    assert.equal((await rig.transfer('to_trading', '1')).error, 'ACCOUNT_MODE_UNKNOWN');
    assert.equal(rig.requests.filter((request) => request.method === 'POST').length, 0);
  }
});

test('documented refusals: 400007 (Universal/Flex Transfer), 200004; undocumented and lost are unknown; both modes', async () => {
  for (const [extra, post] of [
    [{}, 'POST /api/v3/accounts/universal-transfer'],
    [UNIFIED, 'POST /api/ua/v2/account/transfer'],
  ]) {
    const rig = await transferRig('kucoin', routes(extra).table);
    rig.routes[post] = fail('400007', 'Access Denied');
    const permission = await rig.transfer('to_trading', '1');
    assert.equal(permission.error, 'TRANSFER_PERMISSION_MISSING');
    assert.equal(permission.permission, 'Universal/Flex Transfer');
    rig.routes[post] = fail('200004', 'Balance insufficient');
    assert.equal((await rig.transfer('to_trading', '1')).nothingMoved, true);
    for (const handler of [fail('999999', 'new'), lost]) {
      rig.routes[post] = handler;
      const unknown = await rig.transfer('to_trading', '1');
      assert.equal(unknown.status, 'unknown');
      assert.doesNotMatch(unknown.message, /[Nn]othing (was )?moved/);
    }
  }
});

test('a lost response is matched in the ledger (direction, amount, after the journaled time); ambiguous stays unknown', async () => {
  const { table, ledger, uaLedger } = routes();
  const rig = await transferRig('kucoin', table);
  rig.routes['POST /api/v3/accounts/universal-transfer'] = lost;
  const unknown = await rig.transfer('to_trading', '2');
  assert.equal((await rig.status(unknown.transferId)).status, 'unknown');
  ledger.push({
    id: 'x1',
    currency: 'USDT',
    amount: '2.00000000',
    accountType: 'MAIN',
    bizType: 'Transfer',
    direction: 'out',
    createdAt: Date.now() + 1,
  });
  assert.equal((await rig.status(unknown.transferId)).status, 'done');
  const again = await rig.transfer('to_trading', '3');
  ledger.push({
    id: 'x2',
    currency: 'USDT',
    amount: '3',
    accountType: 'MAIN',
    bizType: 'Transfer',
    direction: 'out',
    createdAt: Date.now() + 1,
  });
  ledger.push({
    id: 'x3',
    currency: 'USDT',
    amount: '3',
    accountType: 'MAIN',
    bizType: 'Transfer',
    direction: 'out',
    createdAt: Date.now() + 2,
  });
  assert.equal((await rig.status(again.transferId)).status, 'unknown');
  assert.equal(rig.sent('POST', '/api/v3/accounts/universal-transfer').length, 2);
  const uta = await transferRig('kucoin', routes(UNIFIED).table);
  uta.routes['POST /api/ua/v2/account/transfer'] = lost;
  const lostUta = await uta.transfer('to_trading', '4');
  assert.equal((await uta.status(lostUta.transferId)).status, 'unknown');
  assert.equal(uaLedger.length, 0);
});

// Repair round 1: a ledger row that is already the evidence of another journaled transfer's done is never a
// candidate for a different transfer (decision 6).
const lostAfter = (handler) => (request) => {
  handler(request);
  throw new TypeError('fetch failed: socket hang up');
};

test('a lost transfer never resolves done on the ledger row of a later identical transfer (Classic and UTA)', async () => {
  for (const [extra, post] of [
    [{}, 'POST /api/v3/accounts/universal-transfer'],
    [UNIFIED, 'POST /api/ua/v2/account/transfer'],
  ]) {
    const { table } = routes(extra);
    const rig = await transferRig('kucoin', table);
    rig.routes[post] = lost;
    const first = await rig.transfer('to_trading', '2');
    assert.equal(first.status, 'unknown', JSON.stringify(first));
    rig.routes[post] = table[post];
    const second = await rig.transfer('to_trading', '2');
    assert.equal(second.status, 'done', JSON.stringify(second));
    const status = await rig.status(first.transferId);
    assert.equal(status.status, 'unknown', `${post}: ${JSON.stringify(status)}`);
    assert.doesNotMatch(status.message, /[Nn]othing (was )?moved/);
    assert.equal((await rig.status(second.transferId)).status, 'done');
    assert.equal(rig.sent('POST', post.slice(5)).length, 2);
  }
});

test("a lost transfer that did move resolves done on the ledger row that is not another transfer's (Classic and UTA)", async () => {
  for (const [extra, post] of [
    [{}, 'POST /api/v3/accounts/universal-transfer'],
    [UNIFIED, 'POST /api/ua/v2/account/transfer'],
  ]) {
    const { table, ledger, uaLedger } = routes(extra);
    const rig = await transferRig('kucoin', table);
    // The first transfer arrives and moves, a second before the later one is journaled; its answer is lost.
    rig.routes[post] = lostAfter((request) => {
      table[post](request);
      const row = (extra === UNIFIED ? uaLedger : ledger).at(-1);
      if (extra === UNIFIED) row.ts = (Date.now() - 1000) * 1_000_000;
      else row.createdAt = Date.now() - 1000;
    });
    const first = await rig.transfer('to_trading', '2', { now: () => Date.now() - 600_000 });
    assert.equal(first.status, 'unknown', JSON.stringify(first));
    rig.routes[post] = table[post];
    const second = await rig.transfer('to_trading', '2');
    assert.equal(second.status, 'done', JSON.stringify(second));
    assert.equal((extra === UNIFIED ? uaLedger : ledger).length, 2);
    const status = await rig.status(first.transferId);
    assert.equal(status.status, 'done', `${post}: ${JSON.stringify(status)}`);
    assert.match(status.message, /moved 2 USDT/);
    assert.equal((await rig.status(second.transferId)).status, 'done');
  }
});
