// Phase B, step 4a: Binance transfers in classic, Portfolio Margin (PM_2) and PM Pro (PM_1, PM_3) accounts,
// on a real pinned ccxt client with a local transport.

import assert from 'node:assert/strict';
import test from 'node:test';
import { answer, lost, transferRig } from './transfer-rig.mjs';

const NOW = Date.now();
const DAY = 24 * 60 * 60_000;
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

// Repair round 3, H2 (owner's live check on 652e2fa): transfers Binance accepted with tranId 441967402081
// (MAIN_UMFUTURE) and 442005469111 (UMFUTURE_MAIN) moved and were listed in Binance's transfer history, but
// fundkit never found them. Binance records the time of a universal transfer in whole seconds (its documented
// response example: "timestamp": 1544433328000; ccxt's recorded answer: "timestamp": 1614640878000) and filters
// GET /sapi/v1/asset/transfer by startTime itself: with startTime = the journaled time in milliseconds, a transfer
// made within the same second as it was journaled is never listed.

/**
 * GET /sapi/v1/asset/transfer as Binance documents it (developers.binance.com, "Query User Universal Transfer
 * History"): type mandatory; startTime/endTime filter on the record's timestamp (the last 7 days when neither is
 * sent); current (default 1) and size (default 10, max 100) page the rows. The body is written by hand so that
 * tranId is the exact JSON integer token Binance sends; total 0 comes without rows.
 */
function documentedHistory(history, queries) {
  return (request) => {
    const query = request.query;
    queries.push(query);
    assert.ok(query.type, 'type is mandatory');
    const size = query.size === undefined ? 10 : Number(query.size);
    const current = query.current === undefined ? 1 : Number(query.current);
    assert.ok(size >= 1 && size <= 100 && current >= 1, JSON.stringify(query));
    const now = Date.now();
    const start = query.startTime === undefined ? now - 7 * DAY : Number(query.startTime);
    const end = query.endTime === undefined ? now : Number(query.endTime);
    const rows = history
      .filter((row) => row.type === query.type && row.timestamp >= start && row.timestamp <= end)
      .sort((a, b) => b.timestamp - a.timestamp);
    if (rows.length === 0) return '{"total":0}';
    const page = rows
      .slice((current - 1) * size, current * size)
      .map(
        (row) =>
          `{"asset":"USDT","amount":${JSON.stringify(row.amount)},"type":"${row.type}",` +
          `"status":"${row.status}","tranId":${row.tranId},"timestamp":${row.timestamp}}`,
      );
    return `{"total":${rows.length},"rows":[${page.join(',')}]}`;
  };
}

/**
 * A rig whose POST /sapi/v1/asset/transfer moves the money at Binance's clock `at` (ms), lists the record at
 * its whole second, and answers `tranIds` in turn (each a JSON integer token, as text).
 */
async function liveLikeRig(tranIds, { at }) {
  const history = [];
  const queries = [];
  const { table } = routes();
  const rig = await transferRig('binance', {
    ...table,
    'POST /sapi/v1/asset/transfer': (request) => {
      const params = { ...request.query, ...(request.body ?? {}) };
      const tranId = tranIds.shift();
      history.push({
        amount: params.amount,
        type: params.type,
        status: 'CONFIRMED',
        tranId,
        timestamp: Math.floor(at / 1000) * 1000,
      });
      return `{"tranId":${tranId}}`;
    },
    'GET /sapi/v1/asset/transfer': documentedHistory(history, queries),
  });
  return { rig, history, queries };
}

test('H2: a transfer Binance lists by its tranId (441967402081, 442005469111) at the whole second it was journaled in: done', async () => {
  // Journaled half a second into a second; Binance takes it 200 ms later, in the same second.
  const journaled = (Math.floor(Date.now() / 1000) - 30) * 1000 + 500;
  const { rig, queries } = await liveLikeRig(['441967402081', '442005469111'], { at: journaled + 200 });
  const inward = await rig.transfer('to_trading', '1', { now: () => journaled });
  assert.equal(inward.status, 'done', JSON.stringify(inward));
  assert.equal(inward.exchangeId, '441967402081');
  assert.equal(inward.exchangeCode, 'CONFIRMED');
  const outward = await rig.transfer('to_deposit', '1', { now: () => journaled });
  assert.equal(outward.status, 'done', JSON.stringify(outward));
  assert.equal(outward.exchangeId, '442005469111');
  assert.deepEqual(
    queries.map((query) => query.type),
    ['MAIN_UMFUTURE', 'UMFUTURE_MAIN'],
  );
  for (const query of queries) {
    assert.ok(Number(query.startTime) <= Math.floor(journaled / 1000) * 1000, JSON.stringify(query));
    assert.ok(Number(query.endTime) >= journaled, JSON.stringify(query));
    assert.equal(query.current, '1');
    assert.equal(query.size, '100');
  }
});

test('H2: a tranId listed only later resolves done on exchange_transfer_status (the records of 652e2fa)', async () => {
  const journaled = (Math.floor(Date.now() / 1000) - 600) * 1000 + 900;
  const { rig, history } = await liveLikeRig(['441967402081'], { at: journaled + 50 });
  const listed = [];
  const post = rig.routes['POST /sapi/v1/asset/transfer'];
  rig.routes['POST /sapi/v1/asset/transfer'] = (request) => {
    const reply = post(request);
    listed.push(history.pop()); // Binance lists it a little later
    return reply;
  };
  const sent = await rig.transfer('to_trading', '1', { now: () => journaled });
  assert.equal(sent.status, 'unknown', JSON.stringify(sent));
  assert.match(sent.exchangeText, /tranId 441967402081/);
  history.push(...listed);
  const status = await rig.status(sent.transferId);
  assert.equal(status.status, 'done', JSON.stringify(status));
  assert.equal(status.exchangeId, '441967402081');
});

test('H2: tranId is compared exactly: 9007199254740993 is not 9007199254740992 (above 2^53)', async () => {
  const journaled = (Math.floor(Date.now() / 1000) - 30) * 1000 + 100;
  const { rig, history } = await liveLikeRig(['9007199254740993'], { at: journaled + 100 });
  // Another transfer whose tranId is the same JS number, failed, in the same second.
  history.push({
    amount: '1',
    type: 'MAIN_UMFUTURE',
    status: 'FAILED',
    tranId: '9007199254740992',
    timestamp: Math.floor(journaled / 1000) * 1000,
  });
  const done = await rig.transfer('to_trading', '1', { now: () => journaled });
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.exchangeId, '9007199254740993');
  assert.equal(done.exchangeCode, 'CONFIRMED');
});

test('H2: a lost answer that moved in the second it was journaled is found by amount (same cause)', async () => {
  const journaled = (Math.floor(Date.now() / 1000) - 30) * 1000 + 700;
  const { rig } = await liveLikeRig(['441967402099'], { at: journaled + 100 });
  const post = rig.routes['POST /sapi/v1/asset/transfer'];
  rig.routes['POST /sapi/v1/asset/transfer'] = (request) => {
    post(request);
    throw new TypeError('fetch failed: socket hang up');
  };
  const sent = await rig.transfer('to_trading', '2', { now: () => journaled });
  assert.equal(sent.status, 'unknown', JSON.stringify(sent));
  const status = await rig.status(sent.transferId);
  assert.equal(status.status, 'done', JSON.stringify(status));
  assert.equal(status.exchangeId, '441967402099');
});

test('H2: more than one page of history: the tranId on page 2 is found (current/size paging)', async () => {
  const journaled = (Math.floor(Date.now() / 1000) - 30) * 1000 + 500;
  const { rig, history, queries } = await liveLikeRig(['442005469111'], { at: journaled + 100 });
  for (let i = 0; i < 150; i += 1) {
    history.push({
      amount: '5',
      type: 'MAIN_UMFUTURE',
      status: 'CONFIRMED',
      tranId: String(442005469200 + i),
      // Later transfers, ten per whole second, all before now: newest first, so this one is on page 2.
      timestamp: Math.floor(journaled / 1000) * 1000 + 1000 + Math.floor(i / 10) * 1000,
    });
  }
  const done = await rig.transfer('to_trading', '1', { now: () => journaled });
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.exchangeId, '442005469111');
  assert.deepEqual(
    queries.map((query) => query.current),
    ['1', '2'],
  );
});

// Repair round 3, H3 (owner's live check on 652e2fa): with "Permits Universal Transfer" off, the transfer was
// answered unknown "no documented answer from Binance (PermissionDenied)". Binance answers -1002 UNAUTHORIZED "You
// are not authorized to execute this request." (developers.binance.com/docs/wallet/error-code); ccxt 4.5.95 maps
// that message to PermissionDenied and throws "binance <msg>" without the body (binance.js handleErrors,
// exceptions.exact), so fundkit lost Binance's code. The raw body decides.
test('H3: -1002 on the transfer POST (ccxt: PermissionDenied, no body): refused, TRANSFER_PERMISSION_MISSING, code -1002 in the text', async () => {
  const rig = await transferRig('binance', routes().table);
  rig.routes['POST /sapi/v1/asset/transfer'] = answer(401, {
    code: -1002,
    msg: 'You are not authorized to execute this request.',
  });
  // The cause, pinned: ccxt's error carries neither the code nor the body.
  let raw = null;
  try {
    await rig.client.sapiPostAssetTransfer({ type: 'MAIN_UMFUTURE', asset: 'USDT', amount: '1' });
  } catch (error) {
    raw = error;
  }
  assert.equal(raw?.name, 'PermissionDenied');
  assert.equal(raw.message, 'binance You are not authorized to execute this request.');
  const refused = await rig.transfer('to_trading', '1');
  assert.equal(refused.status, 'refused', JSON.stringify(refused));
  assert.equal(refused.error, 'TRANSFER_PERMISSION_MISSING');
  assert.equal(refused.permission, 'Permits Universal Transfer');
  assert.equal(refused.exchangeCode, '-1002');
  assert.equal(refused.nothingMoved, true);
  assert.match(refused.message, /-1002: UNAUTHORIZED: You are not authorized to execute this request\./);
  assert.match(refused.message, /"Permits Universal Transfer"/);
  assert.equal(rig.journal.readTransfer(refused.transferId).record.state, 'refused');
  // -2015 (the key, its IP whitelist or its permissions) keeps Binance's code and names every cause.
  rig.routes['POST /sapi/v1/asset/transfer'] = answer(401, {
    code: -2015,
    msg: 'Invalid API-key, IP, or permissions for action.',
  });
  const generic = await rig.transfer('to_trading', '1');
  assert.equal(generic.status, 'refused', JSON.stringify(generic));
  assert.equal(generic.error, 'TRANSFER_PERMISSION_MISSING');
  assert.match(generic.message, /-2015: REJECTED_MBX_KEY: Invalid API-key, IP, or permissions for action\./);
});
