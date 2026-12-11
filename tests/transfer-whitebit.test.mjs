// Phase B, step 4h: WhiteBIT transfers between the main and collateral balances. No client id: a 201 answer
// is "accepted" and the transfer history confirms it; the transferable figure is the smaller of
// availableWithoutBorrow and freeMargin. Real pinned ccxt client, local transport.

import assert from 'node:assert/strict';
import test from 'node:test';
import { answer, lost, transferRig } from './transfer-rig.mjs';

function routes(extra = {}) {
  const history = [];
  const table = {
    'POST /api/v4/main-account/balance': { main_balance: '40', pending_deposit_amount: '5' },
    'POST /api/v4/collateral-account/balance-summary': [
      { asset: 'USDT', balance: '20', borrow: '0', availableWithoutBorrow: '18', availableWithBorrow: '50' },
    ],
    'POST /api/v4/collateral-account/summary': {
      equity: '20',
      margin: '3',
      freeMargin: '16.5',
      unrealizedFunding: '0',
      pnl: '0',
      leverage: 3,
    },
    'POST /api/v4/main-account/transfer': (request) => {
      history.unshift({
        id: `id-${history.length}`,
        currency: 'USDT',
        amount: request.body.amount,
        from_balance: request.body.from,
        to_balance: request.body.to,
        created_at: Math.floor(Date.now() / 1000),
      });
      return { status: 201, text: '[]' };
    },
    'POST /api/v4/main-account/transfer/history': (request) => ({
      data: history.filter(
        (row) => row.from_balance === request.body.from_balance && row.to_balance === request.body.to_balance,
      ),
      limit: 100,
      offset: 0,
    }),
    ...extra,
  };
  return { table, history };
}

test('main -> collateral: the exact body; 201 then a history record is done; the limit subtracts held deposits', async () => {
  const rig = await transferRig('whitebit', routes().table);
  const context = await rig.adapter.detect();
  assert.deepEqual([context.deposit, context.trading], ['main', 'collateral']);
  assert.equal((await rig.adapter.depositAvailable(context, 'main')).amount, '35');
  assert.equal((await rig.transfer('to_trading', '35.01')).error, 'TRANSFER_EXCEEDS_AVAILABLE');
  const done = await rig.transfer('to_trading', '35');
  assert.equal(done.status, 'done', JSON.stringify(done));
  const [sent] = rig.sent('POST', '/api/v4/main-account/transfer');
  assert.deepEqual(
    { from: sent.from, to: sent.to, ticker: sent.ticker, amount: sent.amount },
    { from: 'main', to: 'collateral', ticker: 'USDT', amount: '35' },
  );
});

test('to_deposit max is the smaller of availableWithoutBorrow and freeMargin', async () => {
  const rig = await transferRig('whitebit', routes().table);
  const max = await rig.transfer('to_deposit', 'max');
  assert.equal(max.amount, '16.5', JSON.stringify(max));
  rig.routes['POST /api/v4/collateral-account/summary'] = { freeMargin: '30' };
  const other = await rig.transfer('to_deposit', 'max');
  assert.equal(other.amount, '18');
  assert.deepEqual(
    rig.sent('POST', '/api/v4/main-account/transfer').map((p) => [p.from, p.to]),
    [
      ['collateral', 'main'],
      ['collateral', 'main'],
    ],
  );
});

test('201 without a history record yet is pending (accepted, queued); status later finds it', async () => {
  const { table, history } = routes();
  const rig = await transferRig('whitebit', table);
  rig.routes['POST /api/v4/main-account/transfer'] = () => ({ status: 201, text: '[]' });
  const pending = await rig.transfer('to_trading', '1');
  assert.equal(pending.status, 'pending', JSON.stringify(pending));
  history.unshift({
    id: 'later',
    currency: 'USDT',
    amount: '1',
    from_balance: 'main',
    to_balance: 'collateral',
    created_at: Math.floor(Date.now() / 1000),
  });
  assert.equal((await rig.status(pending.transferId)).status, 'done');
});

test('documented refusals: 403 (Balance transfer), 422 code 3; undocumented or lost is unknown', async () => {
  const rig = await transferRig('whitebit', routes().table);
  rig.routes['POST /api/v4/main-account/transfer'] = answer(403, {
    code: 0,
    message: "You don't have permission to use this endpoint.",
  });
  const permission = await rig.transfer('to_trading', '1');
  assert.equal(permission.error, 'TRANSFER_PERMISSION_MISSING');
  assert.equal(permission.permission, 'Balance transfer');
  rig.routes['POST /api/v4/main-account/transfer'] = answer(422, {
    code: 3,
    message: 'Inner validation failed',
    errors: { amount: ["You don't have such amount for transfer"] },
  });
  const balance = await rig.transfer('to_trading', '1');
  assert.equal(balance.status, 'refused');
  assert.equal(balance.nothingMoved, true);
  for (const handler of [
    answer(503, { code: 9, message: 'Service unavailable' }),
    answer(422, { code: 77, message: 'new' }),
    lost,
  ]) {
    rig.routes['POST /api/v4/main-account/transfer'] = handler;
    const unknown = await rig.transfer('to_trading', '1');
    assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
    assert.doesNotMatch(unknown.message, /[Nn]othing (was )?moved/);
  }
});

test('a lost response is matched in the history; two identical records stay unknown; status never sends', async () => {
  const { table, history } = routes();
  const rig = await transferRig('whitebit', table);
  rig.routes['POST /api/v4/main-account/transfer'] = lost;
  const unknown = await rig.transfer('to_trading', '2');
  assert.equal((await rig.status(unknown.transferId)).status, 'unknown');
  history.unshift({
    id: 'a',
    currency: 'USDT',
    amount: '2',
    from_balance: 'main',
    to_balance: 'collateral',
    created_at: Math.floor(Date.now() / 1000),
  });
  history.unshift({
    id: 'b',
    currency: 'USDT',
    amount: '2',
    from_balance: 'main',
    to_balance: 'collateral',
    created_at: Math.floor(Date.now() / 1000),
  });
  assert.equal((await rig.status(unknown.transferId)).status, 'unknown');
  history.splice(0, 1);
  assert.equal((await rig.status(unknown.transferId)).status, 'done');
  assert.equal(rig.sent('POST', '/api/v4/main-account/transfer').length, 1);
});

// Repair round 1 (decision 6): a history row is a transfer's evidence only when it cannot belong to another
// journaled transfer of that direction and amount that may have moved and is not resolved yet.
const row = (id, seconds) => ({
  id,
  currency: 'USDT',
  amount: '2',
  from_balance: 'main',
  to_balance: 'collateral',
  created_at: Math.floor(seconds),
});
const acceptedUnlisted = { status: 201, text: '[]' };

test('reverse order: a lost transfer, then an identical one accepted (201) but not listed, then one history row: the lost one is not done, never both', async () => {
  const { table, history } = routes();
  const rig = await transferRig('whitebit', table);
  rig.routes['POST /api/v4/main-account/transfer'] = lost;
  const first = await rig.transfer('to_trading', '2');
  rig.routes['POST /api/v4/main-account/transfer'] = acceptedUnlisted;
  const second = await rig.transfer('to_trading', '2');
  assert.equal(second.status, 'pending', JSON.stringify(second));
  history.unshift(row('late', Date.now() / 1000));
  const status = await rig.status(first.transferId);
  assert.equal(status.status, 'unknown', JSON.stringify(status));
  assert.doesNotMatch(status.message, /[Nn]othing (was )?moved/);
  assert.match(status.message, /may own/);
  const later = await rig.status(second.transferId);
  assert.notEqual(later.status, 'done', JSON.stringify(later));
  assert.equal(rig.sent('POST', '/api/v4/main-account/transfer').length, 2);
});

test('two moves, the later one accepted (201) before the rows appear: both are done, on distinct rows', async () => {
  const { table, history } = routes();
  const rig = await transferRig('whitebit', table);
  rig.routes['POST /api/v4/main-account/transfer'] = () => {
    history.unshift(row('early', Date.now() / 1000 - 300));
    throw new TypeError('fetch failed: socket hang up');
  };
  const first = await rig.transfer('to_trading', '2', { now: () => Date.now() - 600_000 });
  rig.routes['POST /api/v4/main-account/transfer'] = acceptedUnlisted;
  const second = await rig.transfer('to_trading', '2');
  assert.equal(second.status, 'pending', JSON.stringify(second));
  history.unshift(row('late', Date.now() / 1000));
  const status = await rig.status(first.transferId);
  assert.equal(status.status, 'done', JSON.stringify(status));
  assert.equal(status.exchangeId, 'early');
  const later = await rig.status(second.transferId);
  assert.equal(later.status, 'done', JSON.stringify(later));
  assert.equal(later.exchangeId, 'late');
});
