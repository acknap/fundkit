// Automatic transfer spec (KuCoin spot, Binance unlock), decision 3: exchange_transfer's `from: "spot"` moves
// USDT from KuCoin Classic's Spot account (TRADE) to the Futures account (CONTRACT) after checking TRADE's
// available amount; exchange_transfer_status resolves it from the TRADE ledger; any other exchange, a KuCoin
// unified account or to_deposit is held (TRANSFER_SOURCE_UNSUPPORTED) and nothing is sent; exchange_balances
// shows the Spot account of a Classic account.

import assert from 'node:assert/strict';
import test from 'node:test';
import { kucoinRoutes, okxRoutes } from './exchange-fakes.mjs';
import { FAKE_KEYS } from './helpers.mjs';
import { transferSession } from './transfer-session.mjs';
import { wiredVenue } from './wired.mjs';

const TRANSFER = '/api/v3/accounts/universal-transfer';

async function clients(state) {
  const kucoin = await wiredVenue('kucoin', kucoinRoutes(state), { password: FAKE_KEYS.KUCOIN_PASSWORD });
  kucoin.client.enableRateLimit = false;
  const okx = await wiredVenue('okx', okxRoutes(state), { password: FAKE_KEYS.OKX_PASSWORD });
  okx.client.enableRateLimit = false;
  return { kucoin, okx };
}

const posts = (requests, pathname) =>
  requests.filter((request) => request.method === 'POST' && request.path === pathname);

test('decision 3: from "spot" moves TRADE -> CONTRACT after reading TRADE available; status resolves it to done', async (t) => {
  const state = { kucoinTradeAvailable: '482.06' };
  const { kucoin } = await clients(state);
  const { call } = await transferSession(t, { clients: { kucoin: kucoin.client } });

  // Above the Spot account's available amount: held before any transfer call.
  const over = await call('exchange_transfer', {
    exchange: 'kucoin',
    direction: 'to_trading',
    amount: '482.07',
    from: 'spot',
  });
  assert.equal(over.error, 'TRANSFER_EXCEEDS_AVAILABLE', JSON.stringify(over));
  assert.equal(over.nothingMoved, true);
  assert.match(over.message, /Spot account available: 482\.06/);
  assert.equal(posts(kucoin.requests, TRANSFER).length, 0);

  const reads = kucoin.requests.length;
  const done = await call('exchange_transfer', {
    exchange: 'kucoin',
    direction: 'to_trading',
    amount: '482.06',
    from: 'spot',
  });
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.deepEqual([done.from, done.to, done.amount], ['TRADE', 'CONTRACT', '482.06']);
  // TRADE's available amount is read just before the call; MAIN's is not.
  const after = kucoin.requests.slice(reads);
  const accountReads = after.filter((request) => request.path === '/api/v1/accounts');
  assert.deepEqual(
    accountReads.map((request) => request.query.type),
    ['trade'],
  );
  assert.ok(after.indexOf(accountReads[0]) < after.findIndex((request) => request.path === TRANSFER));
  assert.equal(state.kucoinTransfers.length, 1);
  const [request] = state.kucoinTransfers;
  assert.deepEqual(
    [request.fromAccountType, request.toAccountType, request.amount, request.type, request.currency],
    ['TRADE', 'CONTRACT', '482.06', 'INTERNAL', 'USDT'],
  );
  const status = await call('exchange_transfer_status', { transferId: done.transferId });
  assert.equal(status.status, 'done', JSON.stringify(status));
  assert.match(status.exchangeText, /KuCoin TRADE ledger/);
  assert.equal(state.kucoinTransfers.length, 1);
});

test('decision 3: a lost answer of a TRADE -> CONTRACT transfer is unknown, never "nothing moved"; status finds its TRADE ledger row, not a MAIN row', async (t) => {
  const state = {};
  const routes = kucoinRoutes(state);
  const send = routes[`POST ${TRANSFER}`];
  const kucoin = await wiredVenue('kucoin', routes, { password: FAKE_KEYS.KUCOIN_PASSWORD });
  kucoin.client.enableRateLimit = false;
  const { call } = await transferSession(t, { clients: { kucoin: kucoin.client } });
  // A MAIN -> CONTRACT transfer of the same amount first: its MAIN ledger row is not the spot transfer's.
  const main = await call('exchange_transfer', { exchange: 'kucoin', direction: 'to_trading', amount: '2' });
  assert.equal(main.status, 'done', JSON.stringify(main));
  assert.equal(main.from, 'MAIN');
  // KuCoin takes the spot transfer, then the answer is lost.
  routes[`POST ${TRANSFER}`] = (request) => {
    send(request);
    throw new TypeError('fetch failed: socket hang up');
  };
  // ...and its TRADE ledger row is not listed yet.
  const ledger = routes['GET /api/v1/accounts/ledgers'];
  routes['GET /api/v1/accounts/ledgers'] = (request) => {
    const answer = ledger(request);
    answer.data.items = answer.data.items.filter((row) => row.accountType !== 'TRADE');
    return answer;
  };
  const lost = await call('exchange_transfer', {
    exchange: 'kucoin',
    direction: 'to_trading',
    amount: '2',
    from: 'spot',
  });
  assert.equal(lost.status, 'unknown', JSON.stringify(lost));
  assert.equal(lost.nothingMoved, undefined);
  assert.doesNotMatch(lost.message, /[Nn]othing (was )?moved/);
  const notYet = await call('exchange_transfer_status', { transferId: lost.transferId });
  assert.equal(notYet.status, 'unknown', JSON.stringify(notYet));
  assert.match(notYet.message, /KuCoin TRADE ledger shows no matching record yet/);
  routes['GET /api/v1/accounts/ledgers'] = ledger;
  const status = await call('exchange_transfer_status', { transferId: lost.transferId });
  assert.equal(status.status, 'done', JSON.stringify(status));
  assert.match(status.exchangeText, /KuCoin TRADE ledger lists it/);
  assert.equal(state.kucoinTransfers.length, 2);
});

test('decision 3: from "spot" on another exchange, a KuCoin unified account or to_deposit is held; nothing is sent', async (t) => {
  const state = {};
  const { kucoin, okx } = await clients(state);
  const { call, session } = await transferSession(t, {
    clients: { kucoin: kucoin.client, okx: okx.client },
  });
  const okxHeld = await call('exchange_transfer', {
    exchange: 'okx',
    direction: 'to_trading',
    amount: '1',
    from: 'spot',
  });
  assert.equal(okxHeld.error, 'TRANSFER_SOURCE_UNSUPPORTED', JSON.stringify(okxHeld));
  assert.equal(okxHeld.nothingMoved, true);
  assert.equal(posts(okx.requests, '/api/v5/asset/transfer').length, 0);

  const toDeposit = await call('exchange_transfer', {
    exchange: 'kucoin',
    direction: 'to_deposit',
    amount: '1',
    from: 'spot',
  });
  assert.equal(toDeposit.error, 'TRANSFER_SOURCE_UNSUPPORTED', JSON.stringify(toDeposit));
  assert.equal(toDeposit.nothingMoved, true);

  state.kucoinMode = 'UNIFIED';
  const uta = await call('exchange_transfer', {
    exchange: 'kucoin',
    direction: 'to_trading',
    amount: '1',
    from: 'spot',
  });
  assert.equal(uta.error, 'TRANSFER_SOURCE_UNSUPPORTED', JSON.stringify(uta));
  assert.equal(uta.nothingMoved, true);
  assert.equal(posts(kucoin.requests, TRANSFER).length, 0);
  assert.equal(posts(kucoin.requests, '/api/ua/v2/account/transfer').length, 0);
  assert.equal(state.kucoinTransfers.length, 0);

  // The tool's input schema takes only "spot".
  const other = await session.call('exchange_transfer', {
    exchange: 'kucoin',
    direction: 'to_trading',
    amount: '1',
    from: 'funding',
  });
  assert.equal(other.isError, true);
  assert.match(other.content[0].text, /from/);
  assert.equal(state.kucoinTransfers.length, 0);
});

test('decision 3: exchange_balances for KuCoin Classic also shows the Spot account (TRADE); unified shows none', async (t) => {
  const state = { kucoinTradeAvailable: '482.06' };
  const { kucoin } = await clients(state);
  const { call } = await transferSession(t, { clients: { kucoin: kucoin.client } });
  const classic = await call('exchange_balances', { exchange: 'kucoin' });
  assert.deepEqual(
    [
      classic.mode,
      classic.deposit.account,
      classic.deposit.availableUSDT,
      classic.trading.account,
      classic.trading.transferableUSDT,
    ],
    ['classic', 'MAIN', '100', 'CONTRACT', '50'],
  );
  assert.deepEqual(classic.spot, {
    account: 'TRADE',
    label: 'spot account',
    availableUSDT: '482.06',
    field: 'Spot account available',
  });
  state.kucoinMode = 'UNIFIED';
  const unified = await call('exchange_balances', { exchange: 'kucoin' });
  assert.equal(unified.mode, 'uta');
  assert.equal(Object.hasOwn(unified, 'spot'), false);
});
