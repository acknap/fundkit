// Phase B, step 4a: Binance transfers in classic, Portfolio Margin (PM_2) and PM Pro (PM_1, PM_3) accounts,
// on a real pinned ccxt client with a local transport.

import assert from 'node:assert/strict';
import test from 'node:test';
import { answer, lost, transferRig } from './transfer-rig.mjs';

const NOW = Date.now();
const CLASSIC = answer(400, { code: -21001, msg: 'Request ID is not a Portfolio Margin Account.' });

function routes(extra = {}) {
  const history = [];
  const table = {
    'GET /sapi/v1/portfolio/account': CLASSIC,
    'POST /sapi/v3/asset/getUserAsset': [
      {
        asset: 'USDT',
        free: '10.5',
        locked: '0',
        freeze: '0',
        withdrawing: '0',
        ipoable: '0',
        btcValuation: '0',
      },
    ],
    'POST /sapi/v1/asset/get-funding-asset': [
      { asset: 'USDT', free: '3', locked: '0', freeze: '0', withdrawing: '0', btcValuation: '0' },
    ],
    'GET /fapi/v3/balance': [
      { accountAlias: 'x', asset: 'USDT', balance: '5', maxWithdrawAmount: '4.25', availableBalance: '5' },
    ],
    'POST /sapi/v1/asset/transfer': (request) => {
      const params = { ...request.query, ...(request.body ?? {}) };
      const tranId = 13526853623 + history.length;
      history.push({
        asset: 'USDT',
        amount: params.amount,
        type: params.type,
        status: 'CONFIRMED',
        tranId,
        timestamp: Date.now(),
      });
      return { tranId };
    },
    'GET /sapi/v1/asset/transfer': (request) => {
      const rows = history.filter((row) => row.type === request.query.type);
      return { total: rows.length, rows };
    },
    ...extra,
  };
  return { table, history };
}

test('classic: mode, balances, to_trading moves exactly the amount MAIN_UMFUTURE and ends done', async () => {
  const { table } = routes();
  const rig = await transferRig('binance', table);
  const context = await rig.adapter.detect();
  assert.deepEqual(
    { mode: context.mode, deposit: context.deposit, trading: context.trading, needed: context.needed },
    { mode: 'classic', deposit: 'MAIN', trading: 'UMFUTURE', needed: true },
  );
  assert.deepEqual(await rig.adapter.depositAvailable(context, 'MAIN'), {
    amount: '10.5',
    field: 'spot wallet free',
  });
  assert.equal((await rig.adapter.tradingTransferable(context)).amount, '4.25');
  const done = await rig.transfer('to_trading', '1');
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.exchangeId, '13526853623');
  const [sent] = rig.sent('POST', '/sapi/v1/asset/transfer');
  assert.equal(sent.type, 'MAIN_UMFUTURE');
  assert.equal(sent.asset, 'USDT');
  assert.equal(sent.amount, '1');
  assert.equal(rig.journal.readTransfer(done.transferId).record.state, 'done');
});

test('classic: to_deposit "max" is maxWithdrawAmount, UMFUTURE_MAIN; FUNDING when the deposit row says so', async () => {
  const rig = await transferRig('binance', routes().table);
  const max = await rig.transfer('to_deposit', 'max');
  assert.equal(max.status, 'done', JSON.stringify(max));
  assert.equal(max.amount, '4.25');
  assert.deepEqual(
    rig.sent('POST', '/sapi/v1/asset/transfer').map((p) => [p.type, p.amount]),
    [['UMFUTURE_MAIN', '4.25']],
  );
  const funding = await rig.transfer('to_trading', '3', { depositAccount: 'FUNDING' });
  assert.equal(funding.status, 'done', JSON.stringify(funding));
  assert.equal(funding.from, 'FUNDING');
  assert.equal(rig.sent('POST', '/sapi/v1/asset/transfer')[1].type, 'FUNDING_UMFUTURE');
});

test('above the limit, too many decimals: held before the call, nothing sent; "max" is cut to 8 decimals', async () => {
  const { table } = routes({
    'POST /sapi/v3/asset/getUserAsset': [{ asset: 'USDT', free: '10.123456789', locked: '0' }],
  });
  const rig = await transferRig('binance', table);
  const over = await rig.transfer('to_trading', '10.2');
  assert.equal(over.error, 'TRANSFER_EXCEEDS_AVAILABLE');
  assert.equal(over.nothingMoved, true);
  const deposit = await rig.transfer('to_deposit', '4.26');
  assert.equal(deposit.error, 'TRANSFER_EXCEEDS_AVAILABLE');
  const precise = await rig.transfer('to_trading', '1.123456789');
  assert.equal(precise.error, 'AMOUNT_TOO_PRECISE');
  assert.equal(rig.sent('POST', '/sapi/v1/asset/transfer').length, 0);
  assert.deepEqual(rig.journal.listTransfers(), []);
  const max = await rig.transfer('to_trading', 'max');
  assert.equal(max.amount, '10.12345678');
  assert.equal(rig.sent('POST', '/sapi/v1/asset/transfer')[0].amount, '10.12345678');
});

test('documented refusals: permission (-2015) names the permission; -5002 says nothing was moved; -5012 is pending', async () => {
  const rig = await transferRig('binance', routes().table);
  rig.routes['POST /sapi/v1/asset/transfer'] = answer(401, {
    code: -2015,
    msg: 'Invalid API-key, IP, or permissions for action.',
  });
  const permission = await rig.transfer('to_trading', '1');
  assert.equal(permission.status, 'refused');
  assert.equal(permission.error, 'TRANSFER_PERMISSION_MISSING');
  assert.equal(permission.permission, 'Permits Universal Transfer');
  assert.match(permission.message, /Nothing was moved/);
  rig.routes['POST /sapi/v1/asset/transfer'] = answer(400, {
    code: -5002,
    msg: 'You have insufficient balance.',
  });
  const balance = await rig.transfer('to_trading', '1');
  assert.equal(balance.status, 'refused');
  assert.equal(balance.error, 'TRANSFER_REFUSED');
  assert.equal(balance.nothingMoved, true);
  rig.routes['POST /sapi/v1/asset/transfer'] = answer(400, {
    code: -5012,
    msg: 'Asset transfer is in pending.',
  });
  const pending = await rig.transfer('to_trading', '1');
  assert.equal(pending.status, 'pending');
  assert.doesNotMatch(pending.message, /Nothing was moved/);
});

test('an undocumented error or a lost response is unknown, never "nothing moved"; status resolves it from history', async () => {
  const { table, history } = routes();
  const rig = await transferRig('binance', table);
  rig.routes['POST /sapi/v1/asset/transfer'] = answer(400, { code: -9999, msg: 'something new' });
  const odd = await rig.transfer('to_trading', '1');
  assert.equal(odd.status, 'unknown');
  assert.doesNotMatch(odd.message, /[Nn]othing (was )?moved/);
  assert.match(odd.message, /transfer history/);
  rig.routes['POST /sapi/v1/asset/transfer'] = lost;
  const unknown = await rig.transfer('to_trading', '2');
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  assert.equal(rig.sent('POST', '/sapi/v1/asset/transfer').length, 2);
  // No record yet: still unknown.
  assert.equal((await rig.status(unknown.transferId)).status, 'unknown');
  // The exchange did take it: one matching record after the journaled time.
  history.push({
    asset: 'USDT',
    amount: '2.00000000',
    type: 'MAIN_UMFUTURE',
    status: 'CONFIRMED',
    tranId: 99,
    timestamp: Date.now() + 1,
  });
  const resolved = await rig.status(unknown.transferId);
  assert.equal(resolved.status, 'done', JSON.stringify(resolved));
  assert.equal(resolved.exchangeId, '99');
  // A status call never sends.
  assert.equal(rig.sent('POST', '/sapi/v1/asset/transfer').length, 2);
});

test('a history match with two candidates stays unknown; a record before the journaled time is no candidate', async () => {
  const { table, history } = routes();
  const rig = await transferRig('binance', table);
  rig.routes['POST /sapi/v1/asset/transfer'] = lost;
  const unknown = await rig.transfer('to_trading', '1');
  history.push({
    asset: 'USDT',
    amount: '1',
    type: 'MAIN_UMFUTURE',
    status: 'CONFIRMED',
    tranId: 7,
    timestamp: NOW - 60_000,
  });
  assert.equal((await rig.status(unknown.transferId)).status, 'unknown');
  history.push({
    asset: 'USDT',
    amount: '1',
    type: 'MAIN_UMFUTURE',
    status: 'CONFIRMED',
    tranId: 8,
    timestamp: Date.now() + 1,
  });
  history.push({
    asset: 'USDT',
    amount: '1',
    type: 'MAIN_UMFUTURE',
    status: 'CONFIRMED',
    tranId: 9,
    timestamp: Date.now() + 2,
  });
  const ambiguous = await rig.status(unknown.transferId);
  assert.equal(ambiguous.status, 'unknown');
  assert.match(ambiguous.message, /2 matching records/);
});

test('PM (PM_2): cross margin, maxWithdraw amount; to_deposit refused while USDT is borrowed', async () => {
  const { table } = routes({
    'GET /sapi/v1/portfolio/account': {
      uniMMR: '5',
      accountEquity: '1',
      actualEquity: '1',
      accountMaintMargin: '0',
      accountStatus: 'NORMAL',
      accountType: 'PM_2',
    },
    'GET /papi/v1/margin/maxWithdraw': { amount: '60' },
    'GET /papi/v1/balance': {
      asset: 'USDT',
      totalWalletBalance: '100',
      crossMarginBorrowed: '0',
      crossMarginFree: '100',
    },
  });
  const rig = await transferRig('binance', table);
  const context = await rig.adapter.detect();
  assert.equal(context.mode, 'pm');
  assert.equal(context.trading, 'MARGIN');
  const max = await rig.transfer('to_deposit', 'max');
  assert.equal(max.status, 'done', JSON.stringify(max));
  assert.equal(max.amount, '60');
  const up = await rig.transfer('to_trading', '1');
  assert.equal(up.status, 'done');
  assert.deepEqual(
    rig.sent('POST', '/sapi/v1/asset/transfer').map((p) => p.type),
    ['MARGIN_MAIN', 'MAIN_MARGIN'],
  );
  rig.routes['GET /papi/v1/balance'] = { asset: 'USDT', crossMarginBorrowed: '5' };
  const borrowed = await rig.transfer('to_deposit', '1');
  assert.equal(borrowed.error, 'TRANSFER_BORROWED');
  assert.equal(rig.sent('POST', '/sapi/v1/asset/transfer').length, 2);
});

test('PM Pro (PM_1, PM_3): pmAccountInfo maxWithdrawAmount; borrowed USDT refuses to_deposit', async () => {
  for (const accountType of ['PM_1', 'PM_3']) {
    const { table } = routes({
      'GET /sapi/v1/portfolio/account': { accountType, accountStatus: 'NORMAL', uniMMR: '5' },
      'GET /fapi/v1/pmAccountInfo': { maxWithdrawAmountUSD: '20', asset: 'USDT', maxWithdrawAmount: '19.5' },
      'GET /sapi/v1/portfolio/balance': [
        { asset: 'USDT', totalWalletBalance: '20', crossMarginBorrowed: '0' },
      ],
    });
    const rig = await transferRig('binance', table);
    assert.equal((await rig.adapter.detect()).mode, 'pmpro');
    const max = await rig.transfer('to_deposit', 'max');
    assert.equal(max.amount, '19.5', JSON.stringify(max));
    assert.equal(rig.sent('POST', '/sapi/v1/asset/transfer')[0].type, 'MARGIN_MAIN');
    rig.routes['GET /sapi/v1/portfolio/balance'] = [{ asset: 'USDT', crossMarginBorrowed: '0.1' }];
    assert.equal((await rig.transfer('to_deposit', '1')).error, 'TRANSFER_BORROWED');
  }
});

test('an unlisted or unreadable mode is ACCOUNT_MODE_UNKNOWN and nothing is sent', async () => {
  for (const portfolio of [
    { accountType: 'PM_9' },
    { accountType: 2 },
    answer(400, { code: -1021, msg: 'Timestamp outside recvWindow' }),
    lost,
  ]) {
    const rig = await transferRig('binance', routes({ 'GET /sapi/v1/portfolio/account': portfolio }).table);
    const held = await rig.transfer('to_trading', '1');
    assert.equal(held.error, 'ACCOUNT_MODE_UNKNOWN', JSON.stringify(held));
    assert.equal(held.nothingMoved, true);
    assert.equal(rig.sent('POST', '/sapi/v1/asset/transfer').length, 0);
  }
});

// Repair round 1 (decision 6): a history row is a transfer's evidence only when it cannot belong to another
// journaled transfer. A row carrying another transfer's tranId is that transfer's; a transfer without a tranId
// of that direction and amount that may have moved and is not resolved yet may own any matching row.
const moved = (history, tranId, ms) =>
  history.push({
    asset: 'USDT',
    amount: '2',
    type: 'MAIN_UMFUTURE',
    status: 'CONFIRMED',
    tranId,
    timestamp: ms,
  });

test('reverse order: a lost transfer, then an identical one accepted (tranId) but not listed, then its row: the lost one is not done', async () => {
  const { table, history } = routes();
  const rig = await transferRig('binance', table);
  rig.routes['POST /sapi/v1/asset/transfer'] = lost;
  const first = await rig.transfer('to_trading', '2');
  rig.routes['POST /sapi/v1/asset/transfer'] = () => ({ tranId: 555 });
  const second = await rig.transfer('to_trading', '2');
  assert.equal(second.status, 'unknown', JSON.stringify(second));
  moved(history, 555, Date.now());
  const status = await rig.status(first.transferId);
  assert.equal(status.status, 'unknown', JSON.stringify(status));
  assert.doesNotMatch(status.message, /[Nn]othing (was )?moved/);
  assert.equal((await rig.status(second.transferId)).status, 'done');
  assert.equal((await rig.status(first.transferId)).status, 'unknown');
});

test('reverse order, both answers lost, one row: neither is done (the row may be either one)', async () => {
  const { table, history } = routes();
  const rig = await transferRig('binance', table);
  rig.routes['POST /sapi/v1/asset/transfer'] = lost;
  const first = await rig.transfer('to_trading', '2');
  const second = await rig.transfer('to_trading', '2');
  moved(history, 556, Date.now());
  const status = await rig.status(first.transferId);
  assert.equal(status.status, 'unknown', JSON.stringify(status));
  assert.match(status.message, /may own/);
  assert.equal((await rig.status(second.transferId)).status, 'unknown');
});

test('two moves, two transfers: both are done, on distinct rows (the later one accepted, or its answer lost too)', async () => {
  for (const laterLost of [false, true]) {
    const { table, history } = routes();
    const rig = await transferRig('binance', table);
    rig.routes['POST /sapi/v1/asset/transfer'] = () => {
      moved(history, 700, Date.now() - 300_000);
      throw new TypeError('fetch failed: socket hang up');
    };
    const first = await rig.transfer('to_trading', '2', { now: () => Date.now() - 600_000 });
    rig.routes['POST /sapi/v1/asset/transfer'] = laterLost ? lost : () => ({ tranId: 701 });
    const second = await rig.transfer('to_trading', '2');
    assert.equal(second.status, 'unknown', JSON.stringify(second));
    moved(history, 701, Date.now());
    const status = await rig.status(first.transferId);
    assert.equal(status.status, 'done', `${laterLost}: ${JSON.stringify(status)}`);
    assert.equal(status.exchangeId, '700');
    const later = await rig.status(second.transferId);
    assert.equal(later.status, 'done', `${laterLost}: ${JSON.stringify(later)}`);
    assert.equal(later.exchangeId, '701');
  }
});
