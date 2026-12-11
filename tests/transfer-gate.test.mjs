// Phase B, step 4d: Gate transfers between spot and USDT futures in the classic account mode; the unified
// modes keep spot and trading in one account (notNeeded). Real pinned ccxt client, local transport.

import assert from 'node:assert/strict';
import test from 'node:test';
import { answer, lost, transferRig } from './transfer-rig.mjs';

function routes(extra = {}) {
  const book = [];
  const orders = [];
  const table = {
    'GET /api/v4/unified/unified_mode': { mode: 'classic', settings: {} },
    'GET /api/v4/spot/accounts': [{ currency: 'USDT', available: '20.5', locked: '0', update_id: 1 }],
    'GET /api/v4/futures/usdt/accounts': { total: '9', available: '8.75', currency: 'USDT', bonus: '0' },
    'POST /api/v4/wallet/transfers': (request) => {
      const txId = 59636381286 + orders.length;
      orders.push({ tx_id: String(txId), status: 'SUCCESS' });
      const sign = request.body.to === 'futures' ? '' : '-';
      book.push({
        time: Date.now() / 1000,
        change: `${sign}${request.body.amount}`,
        balance: '1',
        type: 'dnw',
        text: '',
        contract: '',
        trade_id: '',
        id: `b${book.length}`,
      });
      return { tx_id: txId };
    },
    'GET /api/v4/wallet/order_status': (request) =>
      orders.find((order) => order.tx_id === request.query.tx_id) ??
      answer(400, { label: 'ORDER_NOT_FOUND', message: 'not found' }),
    'GET /api/v4/futures/usdt/account_book': () => book,
    ...extra,
  };
  return { table, book, orders };
}

test('classic: spot -> futures (settle usdt), the exact body; order_status SUCCESS is done; max is futures available', async () => {
  const rig = await transferRig('gate', routes().table);
  const context = await rig.adapter.detect();
  assert.deepEqual(
    [context.mode, context.deposit, context.trading, context.needed],
    ['classic', 'spot', 'futures', true],
  );
  const done = await rig.transfer('to_trading', '2.5');
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.exchangeId, '59636381286');
  const [sent] = rig.sent('POST', '/api/v4/wallet/transfers');
  assert.deepEqual(sent, { currency: 'USDT', from: 'spot', to: 'futures', amount: '2.5', settle: 'usdt' });
  const max = await rig.transfer('to_deposit', 'max');
  assert.equal(max.amount, '8.75');
  assert.deepEqual(
    [
      rig.sent('POST', '/api/v4/wallet/transfers')[1].from,
      rig.sent('POST', '/api/v4/wallet/transfers')[1].to,
    ],
    ['futures', 'spot'],
  );
  assert.equal((await rig.transfer('to_trading', '20.6')).error, 'TRANSFER_EXCEEDS_AVAILABLE');
  assert.equal(rig.sent('POST', '/api/v4/wallet/transfers').length, 2);
});

test('single_currency, multi_currency and portfolio: notNeeded, nothing read or sent; another mode holds', async () => {
  for (const mode of ['single_currency', 'multi_currency', 'portfolio']) {
    const rig = await transferRig(
      'gate',
      routes({ 'GET /api/v4/unified/unified_mode': { mode, settings: {} } }).table,
    );
    const reply = await rig.transfer('to_trading', '1');
    assert.equal(reply.status, 'notNeeded', JSON.stringify(reply));
    assert.equal(reply.nothingMoved, true);
    assert.equal(rig.requests.length, 1);
  }
  for (const unified of [
    { mode: 'margin' },
    { mode: 3 },
    {},
    answer(403, { label: 'FORBIDDEN', message: 'no' }),
  ]) {
    const rig = await transferRig('gate', routes({ 'GET /api/v4/unified/unified_mode': unified }).table);
    assert.equal(
      (await rig.transfer('to_trading', '1')).error,
      'ACCOUNT_MODE_UNKNOWN',
      JSON.stringify(unified),
    );
  }
});

test('documented refusals: READ_ONLY/FORBIDDEN (Wallet read-write), BALANCE_NOT_ENOUGH; PENDING and FAIL; others unknown', async () => {
  const { table, orders } = routes();
  const rig = await transferRig('gate', table);
  rig.routes['POST /api/v4/wallet/transfers'] = answer(403, {
    label: 'READ_ONLY',
    message: 'API key is read-only',
  });
  const permission = await rig.transfer('to_trading', '1');
  assert.equal(permission.error, 'TRANSFER_PERMISSION_MISSING');
  assert.equal(permission.permission, 'Wallet read-write');
  rig.routes['POST /api/v4/wallet/transfers'] = answer(400, {
    label: 'BALANCE_NOT_ENOUGH',
    message: 'Balance is not enough',
  });
  const balance = await rig.transfer('to_trading', '1');
  assert.equal(balance.status, 'refused');
  assert.equal(balance.nothingMoved, true);
  rig.routes['POST /api/v4/wallet/transfers'] = table['POST /api/v4/wallet/transfers'];
  rig.routes['GET /api/v4/wallet/order_status'] = (request) => ({
    tx_id: request.query.tx_id,
    status: 'PENDING',
  });
  const pending = await rig.transfer('to_trading', '1');
  assert.equal(pending.status, 'pending');
  rig.routes['GET /api/v4/wallet/order_status'] = (request) => ({
    tx_id: request.query.tx_id,
    status: 'SUCCESS',
  });
  assert.equal((await rig.status(pending.transferId)).status, 'done');
  rig.routes['GET /api/v4/wallet/order_status'] = (request) => ({
    tx_id: request.query.tx_id,
    status: 'FAIL',
  });
  assert.equal((await rig.transfer('to_trading', '1')).status, 'refused');
  for (const handler of [answer(400, { label: 'NEW_LABEL', message: 'x' }), lost]) {
    rig.routes['POST /api/v4/wallet/transfers'] = handler;
    const unknown = await rig.transfer('to_trading', '1');
    assert.equal(unknown.status, 'unknown');
    assert.doesNotMatch(unknown.message, /[Nn]othing (was )?moved/);
  }
  assert.ok(orders.length > 0);
});

test('a lost response is matched in the futures account book (dnw, amount, after the journaled time); two candidates stay unknown', async () => {
  const { table, book } = routes();
  const rig = await transferRig('gate', table);
  rig.routes['POST /api/v4/wallet/transfers'] = lost;
  const unknown = await rig.transfer('to_trading', '3');
  assert.equal((await rig.status(unknown.transferId)).status, 'unknown');
  book.push({ time: Date.now() / 1000 - 3600, change: '3', balance: '3', type: 'dnw', text: '', id: 'old' });
  assert.equal((await rig.status(unknown.transferId)).status, 'unknown');
  book.push({ time: Date.now() / 1000 + 1, change: '3.000', balance: '6', type: 'dnw', text: '', id: 'new' });
  const done = await rig.status(unknown.transferId);
  assert.equal(done.status, 'done', JSON.stringify(done));
  const out = await rig.transfer('to_deposit', '1');
  assert.equal(out.status, 'unknown');
  book.push({ time: Date.now() / 1000 + 1, change: '-1', balance: '5', type: 'dnw', text: '', id: 'o1' });
  book.push({ time: Date.now() / 1000 + 2, change: '-1', balance: '4', type: 'dnw', text: '', id: 'o2' });
  assert.equal((await rig.status(out.transferId)).status, 'unknown');
  assert.equal(rig.sent('POST', '/api/v4/wallet/transfers').length, 2);
});

// Repair round 1: a futures account book row that is already the evidence of another journaled transfer's
// done (by its own row, or as the one row in the window of a transfer done by its tx_id) is never a
// candidate for a different transfer (decision 6).
test('a lost transfer never resolves done on the account book row of a later identical transfer', async () => {
  const { table } = routes();
  const rig = await transferRig('gate', table);
  rig.routes['POST /api/v4/wallet/transfers'] = lost;
  const first = await rig.transfer('to_trading', '3');
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  rig.routes['POST /api/v4/wallet/transfers'] = table['POST /api/v4/wallet/transfers'];
  const second = await rig.transfer('to_trading', '3');
  assert.equal(second.status, 'done', JSON.stringify(second));
  const status = await rig.status(first.transferId);
  assert.equal(status.status, 'unknown', JSON.stringify(status));
  assert.doesNotMatch(status.message, /[Nn]othing (was )?moved/);
  assert.equal((await rig.status(second.transferId)).status, 'done');
  assert.equal(rig.sent('POST', '/api/v4/wallet/transfers').length, 2);
});

test("a lost transfer that did move resolves done on the account book row that is not another transfer's", async () => {
  const { table, book } = routes();
  const rig = await transferRig('gate', table);
  const post = table['POST /api/v4/wallet/transfers'];
  // The first transfer arrives and moves five minutes before the later one; its answer is lost.
  rig.routes['POST /api/v4/wallet/transfers'] = (request) => {
    post(request);
    book.at(-1).time = Date.now() / 1000 - 300;
    throw new TypeError('fetch failed: socket hang up');
  };
  const first = await rig.transfer('to_trading', '3', { now: () => Date.now() - 600_000 });
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  rig.routes['POST /api/v4/wallet/transfers'] = post;
  const second = await rig.transfer('to_trading', '3');
  assert.equal(second.status, 'done', JSON.stringify(second));
  assert.equal(book.length, 2);
  const status = await rig.status(first.transferId);
  assert.equal(status.status, 'done', JSON.stringify(status));
  // A third identical transfer, lost with nothing moved: both rows are already other transfers' evidence.
  rig.routes['POST /api/v4/wallet/transfers'] = lost;
  const third = await rig.transfer('to_trading', '3', { now: () => Date.now() - 900_000 });
  assert.equal((await rig.status(third.transferId)).status, 'unknown');
});

// Repair round 1, reverse order: a later identical transfer that Gate accepted (tx_id) but has not finished yet
// may own the account book row too, so the lost one is not done on it; never two done on one row.
function pendingThenListed(table, orders) {
  return () => {
    const txId = 77700000000 + orders.length;
    orders.push({ tx_id: String(txId), status: 'PENDING' });
    return { tx_id: txId };
  };
}

test('reverse order: a lost transfer, then an identical one accepted and pending, then one book row: the lost one is not done', async () => {
  const { table, book, orders } = routes();
  const rig = await transferRig('gate', table);
  rig.routes['POST /api/v4/wallet/transfers'] = lost;
  const first = await rig.transfer('to_trading', '3');
  rig.routes['POST /api/v4/wallet/transfers'] = pendingThenListed(table, orders);
  const second = await rig.transfer('to_trading', '3');
  assert.equal(second.status, 'pending', JSON.stringify(second));
  book.push({ time: Date.now() / 1000, change: '3', balance: '3', type: 'dnw', text: '', id: 'late' });
  const status = await rig.status(first.transferId);
  assert.equal(status.status, 'unknown', JSON.stringify(status));
  assert.doesNotMatch(status.message, /[Nn]othing (was )?moved/);
  assert.match(status.message, /may own/);
  // Gate finishes the later one: done by its own tx_id; the lost one still is not.
  orders.at(-1).status = 'SUCCESS';
  assert.equal((await rig.status(second.transferId)).status, 'done');
  assert.equal((await rig.status(first.transferId)).status, 'unknown');
  assert.equal(rig.sent('POST', '/api/v4/wallet/transfers').length, 2);
});

test('two moves, the later one pending when the rows appear: the lost one is done on its own book row', async () => {
  const { table, book, orders } = routes();
  const rig = await transferRig('gate', table);
  rig.routes['POST /api/v4/wallet/transfers'] = () => {
    book.push({
      time: Date.now() / 1000 - 300,
      change: '3',
      balance: '3',
      type: 'dnw',
      text: '',
      id: 'early',
    });
    throw new TypeError('fetch failed: socket hang up');
  };
  const first = await rig.transfer('to_trading', '3', { now: () => Date.now() - 600_000 });
  rig.routes['POST /api/v4/wallet/transfers'] = pendingThenListed(table, orders);
  const second = await rig.transfer('to_trading', '3');
  assert.equal(second.status, 'pending', JSON.stringify(second));
  book.push({ time: Date.now() / 1000, change: '3', balance: '6', type: 'dnw', text: '', id: 'late' });
  const status = await rig.status(first.transferId);
  assert.equal(status.status, 'done', JSON.stringify(status));
  assert.equal(rig.journal.readTransfer(first.transferId).record.outcome.historyId, 'early');
  orders.at(-1).status = 'SUCCESS';
  assert.equal((await rig.status(second.transferId)).status, 'done');
});
