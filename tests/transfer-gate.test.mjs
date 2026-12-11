// Phase B, step 4d: Gate transfers between spot and USDT futures in the classic account mode; the unified
// modes keep spot and trading in one account (notNeeded). Real pinned ccxt client, local transport.

import assert from 'node:assert/strict';
import test from 'node:test';
import { answer, lost, transferRig } from './transfer-rig.mjs';

// Live (owner's check on 652e2fa): GET /wallet/order_status, Gate's main-sub account transfer status, answers
// this for every spot <-> futures transfer, also long after it moved.
const ORDER_NOT_EXISTS = answer(400, { label: 'ORDER_NOT_EXISTS', message: 'Order not exists' });

/**
 * A Gate classic account: POST /wallet/transfers moves the money at once and lists it in the futures account
 * book (dnw); GET /wallet/transfers?tx_id= answers Gate's AccountTransferDetail (gate-api 7.2.184: tx_id string,
 * status pending | success | fail) from `orders`; order_status knows none of them.
 */
function routes(extra = {}) {
  const book = [];
  const orders = [];
  const table = {
    'GET /api/v4/unified/unified_mode': { mode: 'classic', settings: {} },
    'GET /api/v4/spot/accounts': [{ currency: 'USDT', available: '20.5', locked: '0', update_id: 1 }],
    'GET /api/v4/futures/usdt/accounts': { total: '9', available: '8.75', currency: 'USDT', bonus: '0' },
    'POST /api/v4/wallet/transfers': (request) => {
      const txId = 59636381286 + orders.length;
      orders.push(detail(txId, request.body, 'success'));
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
    'GET /api/v4/wallet/order_status': ORDER_NOT_EXISTS,
    'GET /api/v4/wallet/transfers': (request) =>
      orders.find((order) => order.tx_id === request.query.tx_id) ??
      answer(400, { label: 'ORDER_NOT_EXISTS', message: 'Order not exists' }),
    'GET /api/v4/futures/usdt/account_book': () => book,
    ...extra,
  };
  return { table, book, orders };
}

/** Gate's AccountTransferDetail for a transfer of `body` (from, to, amount). */
function detail(txId, body, status) {
  return {
    tx_id: String(txId),
    status,
    currency: 'USDT',
    amount: body.amount,
    from_account: body.from,
    to_account: body.to,
    settle: 'usdt',
    currency_pair: null,
  };
}

test('classic: spot -> futures (settle usdt), the exact body; the transfer lookup by tx_id (success) is done; max is futures available', async () => {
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

test('documented refusals: READ_ONLY/FORBIDDEN (Wallet read-write), BALANCE_NOT_ENOUGH; pending and fail; others unknown', async () => {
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
  const lookup = (status) => (request) => ({ ...orders.at(-1), tx_id: request.query.tx_id, status });
  rig.routes['GET /api/v4/wallet/transfers'] = lookup('pending');
  const pending = await rig.transfer('to_trading', '1');
  assert.equal(pending.status, 'pending');
  rig.routes['GET /api/v4/wallet/transfers'] = lookup('success');
  assert.equal((await rig.status(pending.transferId)).status, 'done');
  rig.routes['GET /api/v4/wallet/transfers'] = lookup('fail');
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
    orders.push(detail(txId, { from: 'spot', to: 'futures', amount: '3' }, 'pending'));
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
  orders.at(-1).status = 'success';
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
  orders.at(-1).status = 'success';
  assert.equal((await rig.status(second.transferId)).status, 'done');
});

// Repair round 3, H1 (owner's live check on 652e2fa): GET /wallet/order_status is Gate's main-sub account
// transfer status (Gate APIv4 changelog v4.106.10; gate-api 7.2.184 "Main-Sub Account Transfer Status Query") and
// answered ORDER_NOT_EXISTS for both spot <-> futures transfers that moved, so they stayed unknown forever. Gate
// documents GET /wallet/transfers?tx_id= for a trading account transfer (changelog v4.106.113), and the futures
// account book (type dnw) as the history of POST /wallet/transfers (APIv4 FAQ).
test('H1: order_status answers ORDER_NOT_EXISTS; the lookup by tx_id (GET /wallet/transfers) says success: done', async () => {
  const rig = await transferRig('gate', routes().table);
  const inward = await rig.transfer('to_trading', '1');
  assert.equal(inward.status, 'done', JSON.stringify(inward));
  assert.equal(inward.exchangeId, '59636381286');
  assert.deepEqual(rig.sent('GET', '/api/v4/wallet/transfers'), [{ tx_id: '59636381286' }]);
  const outward = await rig.transfer('to_deposit', '1');
  assert.equal(outward.status, 'done', JSON.stringify(outward));
  assert.equal(outward.exchangeId, '59636381287');
  assert.equal(rig.sent('GET', '/api/v4/wallet/order_status').length, 0);
});

test('H1: no documented answer by tx_id: the futures account book decides, both directions; never refused', async () => {
  const { table } = routes();
  const rig = await transferRig('gate', table);
  const amounts = ['1', '1.5', '2', '2.5', '3'];
  const noAnswers = [
    ORDER_NOT_EXISTS,
    answer(404, { label: 'NOT_FOUND', message: 'Not found' }),
    lost,
    (request) => ({ tx_id: request.query.tx_id, status: 'SUCCESS' }), // not a documented status value
    (request) => ({ tx_id: Number(request.query.tx_id), status: 'success' }), // tx_id not the documented string
  ];
  for (const [i, handler] of noAnswers.entries()) {
    rig.routes['GET /api/v4/wallet/transfers'] = handler;
    for (const direction of ['to_trading', 'to_deposit']) {
      const reply = await rig.transfer(direction, amounts[i]);
      assert.equal(reply.status, 'done', `${i} ${direction}: ${JSON.stringify(reply)}`);
      assert.match(reply.exchangeText, /futures account book lists it/);
      const record = rig.journal.readTransfer(reply.transferId).record;
      assert.match(record.outcome.historyId, /^b\d+$/);
      assert.match(record.outcome.exchangeId, /^\d+$/);
    }
  }
});

test('H1: ORDER_NOT_EXISTS and no book row yet: unknown (never refused, never "nothing moved"); done once the row is listed', async () => {
  const { table, book } = routes();
  const rig = await transferRig('gate', table);
  const post = table['POST /api/v4/wallet/transfers'];
  let held = null;
  rig.routes['POST /api/v4/wallet/transfers'] = (request) => {
    const reply = post(request);
    held = book.pop(); // Gate lists the account book row a little later
    return reply;
  };
  rig.routes['GET /api/v4/wallet/transfers'] = ORDER_NOT_EXISTS;
  const sent = await rig.transfer('to_trading', '1');
  assert.equal(sent.status, 'unknown', JSON.stringify(sent));
  assert.equal(sent.exchangeId, '59636381286');
  assert.doesNotMatch(sent.message, /[Nn]othing (was )?moved/);
  for (let i = 0; i < 2; i += 1) {
    const status = await rig.status(sent.transferId);
    assert.equal(status.status, 'unknown', JSON.stringify(status));
    assert.equal(status.exchangeId, '59636381286');
    assert.match(status.exchangeText, /ORDER_NOT_EXISTS/);
    assert.doesNotMatch(status.message, /[Nn]othing (was )?moved/);
  }
  book.push(held);
  const done = await rig.status(sent.transferId);
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.exchangeId, '59636381286');
  assert.equal(rig.journal.readTransfer(sent.transferId).record.outcome.historyId, 'b0');
  assert.equal(rig.sent('POST', '/api/v4/wallet/transfers').length, 1);
});

test('H1: two identical transfers whose lookups both fail: each takes its own book row, never one row twice', async () => {
  const { table } = routes();
  const rig = await transferRig('gate', table);
  rig.routes['GET /api/v4/wallet/transfers'] = ORDER_NOT_EXISTS;
  const first = await rig.transfer('to_trading', '3');
  const second = await rig.transfer('to_trading', '3');
  assert.equal(first.status, 'done', JSON.stringify(first));
  assert.equal(second.status, 'done', JSON.stringify(second));
  const rows = [first, second].map(
    (reply) => rig.journal.readTransfer(reply.transferId).record.outcome.historyId,
  );
  assert.deepEqual(rows, ['b0', 'b1']);
});
