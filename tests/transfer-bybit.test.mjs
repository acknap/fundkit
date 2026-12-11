// Phase B, step 4b: Bybit transfers between FUND and UNIFIED in a unified trading account (UTA 1.0/2.0),
// on a real pinned ccxt client with a local transport.

import assert from 'node:assert/strict';
import test from 'node:test';
import { lost, transferRig } from './transfer-rig.mjs';

const ok = (result) => ({ retCode: 0, retMsg: 'OK', result, retExtInfo: {}, time: Date.now() });
const fail = (retCode, retMsg) => ({ retCode, retMsg, result: {}, retExtInfo: {}, time: Date.now() });

function routes(extra = {}) {
  const list = [];
  const table = {
    'GET /v5/account/info': ok({ marginMode: 'REGULAR_MARGIN', unifiedMarginStatus: 5, dcpStatus: 'OFF' }),
    'GET /v5/asset/transfer/query-account-coin-balance': ok({
      accountType: 'FUND',
      bizType: 1,
      accountId: '1',
      memberId: '1',
      balance: {
        coin: 'USDT',
        walletBalance: '12',
        transferBalance: '11.5',
        bonus: '0',
        transferSafeAmount: '',
      },
    }),
    'GET /v5/account/withdrawal': ok({
      availableWithdrawal: '4.54549050',
      availableWithdrawalMap: { USDT: '4.54549050' },
    }),
    'POST /v5/asset/transfer/inter-transfer': (request) => {
      list.push({ ...request.body, timestamp: String(Date.now()), status: 'SUCCESS' });
      return ok({ transferId: request.body.transferId, status: 'SUCCESS' });
    },
    'GET /v5/asset/transfer/query-inter-transfer-list': (request) =>
      ok({ list: list.filter((row) => row.transferId === request.query.transferId), nextPageCursor: '' }),
    ...extra,
  };
  return { table, list };
}

test('UTA 1.0 and 2.0: FUND -> UNIFIED with a UUID transferId, the exact body; to_deposit max is availableWithdrawal', async () => {
  for (const status of [3, 4, 5, 6, '5']) {
    const { table } = routes({
      'GET /v5/account/info': ok({ unifiedMarginStatus: status, marginMode: 'REGULAR_MARGIN' }),
    });
    const rig = await transferRig('bybit', table);
    const context = await rig.adapter.detect();
    assert.deepEqual([context.deposit, context.trading, context.needed], ['FUND', 'UNIFIED', true]);
    const done = await rig.transfer('to_trading', '1.5');
    assert.equal(done.status, 'done', JSON.stringify(done));
    const [sent] = rig.sent('POST', '/v5/asset/transfer/inter-transfer');
    assert.match(sent.transferId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.deepEqual(
      { coin: sent.coin, amount: sent.amount, from: sent.fromAccountType, to: sent.toAccountType },
      { coin: 'USDT', amount: '1.5', from: 'FUND', to: 'UNIFIED' },
    );
    assert.equal(rig.journal.readTransfer(done.transferId).record.clientId, sent.transferId);
    const max = await rig.transfer('to_deposit', 'max');
    assert.equal(max.amount, '4.5454905');
    assert.equal(rig.sent('POST', '/v5/asset/transfer/inter-transfer')[1].fromAccountType, 'UNIFIED');
  }
});

test('classic account (1), an unlisted or unreadable status: ACCOUNT_MODE_UNKNOWN, nothing sent', async () => {
  for (const info of [
    ok({ unifiedMarginStatus: 1 }),
    ok({ unifiedMarginStatus: 7 }),
    ok({ unifiedMarginStatus: 5.5 }),
    ok({}),
    fail(10005, 'Permission denied, please check your API key permissions.'),
  ]) {
    const rig = await transferRig('bybit', routes({ 'GET /v5/account/info': info }).table);
    const held = await rig.transfer('to_trading', '1');
    assert.equal(held.error, 'ACCOUNT_MODE_UNKNOWN', JSON.stringify(info));
    assert.equal(rig.sent('POST', '/v5/asset/transfer/inter-transfer').length, 0);
  }
});

test('above transferBalance or availableWithdrawal: TRANSFER_EXCEEDS_AVAILABLE, no transfer call', async () => {
  const rig = await transferRig('bybit', routes().table);
  assert.equal((await rig.transfer('to_trading', '11.6')).error, 'TRANSFER_EXCEEDS_AVAILABLE');
  assert.equal((await rig.transfer('to_deposit', '4.6')).error, 'TRANSFER_EXCEEDS_AVAILABLE');
  assert.equal((await rig.transfer('to_trading', '0.000000001')).error, 'AMOUNT_TOO_PRECISE');
  assert.equal(rig.sent('POST', '/v5/asset/transfer/inter-transfer').length, 0);
});

test('documented answers: PENDING, FAILED, 10005 (AccountTransfer), 131212; undocumented and lost are unknown', async () => {
  const { table, list } = routes();
  const rig = await transferRig('bybit', table);
  rig.routes['POST /v5/asset/transfer/inter-transfer'] = (request) => {
    list.push({ ...request.body, timestamp: String(Date.now()), status: 'PENDING' });
    return ok({ transferId: request.body.transferId, status: 'PENDING' });
  };
  const pending = await rig.transfer('to_trading', '1');
  assert.equal(pending.status, 'pending');
  list.at(-1).status = 'SUCCESS';
  assert.equal((await rig.status(pending.transferId)).status, 'done');
  rig.routes['POST /v5/asset/transfer/inter-transfer'] = (request) =>
    ok({ transferId: request.body.transferId, status: 'FAILED' });
  const failed = await rig.transfer('to_trading', '1');
  assert.equal(failed.status, 'refused');
  assert.equal(failed.nothingMoved, true);
  rig.routes['POST /v5/asset/transfer/inter-transfer'] = fail(
    10005,
    'Permission denied, please check your API key permissions.',
  );
  const permission = await rig.transfer('to_trading', '1');
  assert.equal(permission.error, 'TRANSFER_PERMISSION_MISSING');
  assert.equal(permission.permission, 'AccountTransfer');
  rig.routes['POST /v5/asset/transfer/inter-transfer'] = fail(131212, 'Insufficient balance');
  const balance = await rig.transfer('to_trading', '1');
  assert.equal(balance.status, 'refused');
  assert.match(balance.message, /Nothing was moved/);
  for (const handler of [
    fail(131214, 'TransferId exist'),
    fail(170999, 'new'),
    (request) => ok({ transferId: request.body.transferId, status: 'STATUS_UNKNOWN' }),
    lost,
  ]) {
    rig.routes['POST /v5/asset/transfer/inter-transfer'] = handler;
    const unknown = await rig.transfer('to_trading', '1');
    assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
    assert.doesNotMatch(unknown.message, /[Nn]othing (was )?moved/);
  }
});

test('a lost response is resolved by its transferId; no record stays unknown; status never sends', async () => {
  const { table, list } = routes();
  const rig = await transferRig('bybit', table);
  let taken = null;
  rig.routes['POST /v5/asset/transfer/inter-transfer'] = (request) => {
    taken = request.body;
    throw new TypeError('fetch failed');
  };
  const unknown = await rig.transfer('to_trading', '2');
  assert.equal(unknown.status, 'unknown');
  assert.equal((await rig.status(unknown.transferId)).status, 'unknown');
  list.push({ ...taken, timestamp: String(Date.now()), status: 'SUCCESS' });
  const done = await rig.status(unknown.transferId);
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.deepEqual(
    rig.sent('GET', '/v5/asset/transfer/query-inter-transfer-list').map((query) => query.transferId),
    [taken.transferId, taken.transferId],
  );
  assert.equal(rig.sent('POST', '/v5/asset/transfer/inter-transfer').length, 1);
});
