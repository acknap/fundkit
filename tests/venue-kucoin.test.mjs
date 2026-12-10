// Slice 2: KuCoin (Classic) deposit side through the real pinned ccxt (local transport), from the
// documented response shapes (GET /api/v3/currencies/{currency}, GET /api/v3/deposit-addresses,
// GET /api/v1/deposits; Kucoin/kucoin-universal-sdk spec/rest/api/openapi-*.json).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { chooseNetwork } from '../src/venues/choose.mjs';
import { ADDRESS, DAY, HASH, OTHER_HASH, outcome, wiredVenue } from './wired.mjs';

const { bsc, arbitrum } = NETWORKS;
const CURRENCY = '/api/v3/currencies/USDT';
const ADDRESSES = '/api/v3/deposit-addresses';
const DEPOSITS = '/api/v1/deposits';
const NAMES = { bsc: 'BEP20', arbitrum: 'ARBITRUM' };
const ok = (data) => ({ code: '200000', data });

function chain(network, fields = {}) {
  return {
    chainName: NAMES[network.key],
    withdrawalMinSize: '10',
    depositMinSize: '1',
    withdrawFeeRate: '0',
    withdrawalMinFee: '1',
    isWithdrawEnabled: true,
    isDepositEnabled: true,
    confirms: 15,
    preConfirms: 15,
    contractAddress: network.usdt.toLowerCase(),
    withdrawPrecision: 6,
    maxWithdraw: null,
    maxDeposit: null,
    needTag: false,
    chainId: network.ids.kucoin,
    ...fields,
  };
}

function addressRow(network, fields = {}) {
  return {
    address: ADDRESS,
    memo: '',
    chainId: network.ids.kucoin,
    to: 'MAIN',
    expirationDate: 0,
    currency: 'USDT',
    contractAddress: network.usdt.toLowerCase(),
    chainName: NAMES[network.key],
    ...fields,
  };
}

function item(fields = {}) {
  return {
    currency: 'USDT',
    chain: 'bsc',
    status: 'SUCCESS',
    address: ADDRESS,
    memo: '',
    isInner: false,
    amount: '2.00000000',
    fee: '0.00000000',
    walletTxId: `${HASH}@0`,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
    remark: 'Deposit',
    arrears: false,
    ...fields,
  };
}

function kucoin({ chains, addresses, items = [], depositsText } = {}) {
  return {
    [`GET ${CURRENCY}`]: ok({
      currency: 'USDT',
      name: 'USDT',
      fullName: 'Tether',
      precision: 8,
      chains: chains ?? [chain(bsc), chain(arbitrum)],
    }),
    [`GET ${ADDRESSES}`]: (request) =>
      ok(
        addresses ?? [addressRow(Object.values(NETWORKS).find((n) => n.ids.kucoin === request.query.chain))],
      ),
    [`GET ${DEPOSITS}`]:
      depositsText ??
      ((request) => {
        const start = Number(request.query.startAt);
        const end = Number(request.query.endAt);
        if (end - start > DAY) return { status: 400, text: '{"code":"400100","msg":"range"}' };
        const size = Number(request.query.pageSize);
        const page = Number(request.query.currentPage);
        const rows = items.filter((row) => row.createdAt >= start && row.createdAt <= end);
        return ok({
          currentPage: page,
          pageSize: size,
          totalNum: rows.length,
          totalPage: Math.ceil(rows.length / size),
          items: rows.slice((page - 1) * size, page * size),
        });
      }),
  };
}

const since = () => Date.now() - 60 * 60_000;

test('kucoin: network status (chainId, depositMinSize, contract, needTag) and the network choice', async () => {
  const { venue, requests } = await wiredVenue('kucoin', kucoin());
  const status = await venue.networkStatus(bsc);
  assert.deepEqual(
    [status.enabled, status.minimum.value, status.contractUnconfirmed],
    [true, '1', undefined],
  );
  assert.equal(requests[0].path, CURRENCY);
  assert.equal((await chooseNetwork(venue)).network.key, 'bsc');
  const closed = await wiredVenue(
    'kucoin',
    kucoin({ chains: [chain(bsc, { isDepositEnabled: false }), chain(arbitrum)] }),
  );
  assert.equal((await chooseNetwork(closed.venue)).network.key, 'arbitrum');
  const none = await wiredVenue(
    'kucoin',
    kucoin({
      chains: [chain(bsc, { isDepositEnabled: false }), chain(arbitrum, { isDepositEnabled: false })],
    }),
  );
  const held = await outcome(chooseNetwork(none.venue));
  assert.equal(held.error.code, 'NO_NETWORK_ENABLED');
  assert.match(held.error.message, /BNB Smart Chain \(BEP20\): .*disabled.*Arbitrum One: .*disabled/);
  for (const [chains, code] of [
    [[chain(bsc, { contractAddress: `0x${'1'.repeat(40)}` })], 'CONTRACT_MISMATCH'],
    [[chain(bsc, { isDepositEnabled: 'true' })], 'DEPOSIT_FLAG_UNREADABLE'],
    [[chain(bsc, { needTag: true })], 'MEMO_REQUIRED'],
    [[chain(bsc, { depositMinSize: 1 })], 'DEPOSIT_MINIMUM_UNREADABLE'],
    [[chain(arbitrum)], 'NETWORK_NOT_LISTED'],
  ]) {
    const wired = await wiredVenue('kucoin', kucoin({ chains }));
    assert.equal((await outcome(wired.venue.networkStatus(bsc))).error?.code, code);
  }
  const noMin = await wiredVenue('kucoin', kucoin({ chains: [chain(bsc, { depositMinSize: null })] }));
  assert.equal((await noMin.venue.networkStatus(bsc)).minimum.known, false);
});

test('kucoin: deposit address through v3 (never v1); none, several, memo, wrong contract', async () => {
  const { venue, requests } = await wiredVenue('kucoin', kucoin());
  assert.equal((await venue.depositAddress(arbitrum)).address, ADDRESS);
  const asked = requests.find((r) => r.path === ADDRESSES);
  assert.deepEqual([asked.query.currency, asked.query.chain], ['USDT', 'arbitrum']);
  assert.ok(!requests.some((r) => r.path.startsWith('/api/v1/deposit-address')));
  for (const [addresses, code] of [
    [[], 'DEPOSIT_ADDRESS_MISSING'],
    [null, 'DEPOSIT_ADDRESS_MISSING'],
    [[addressRow(bsc), addressRow(bsc, { to: 'TRADE', address: `0x${'2'.repeat(40)}` })], 'AMBIGUOUS_ROWS'],
    [[addressRow(bsc, { memo: '123' })], 'MEMO_REQUIRED'],
    [[addressRow(bsc, { contractAddress: `0x${'3'.repeat(40)}` })], 'CONTRACT_MISMATCH'],
  ]) {
    const routes = kucoin();
    routes[`GET ${ADDRESSES}`] = ok(addresses);
    const wired = await wiredVenue('kucoin', routes);
    assert.equal(
      (await outcome(wired.venue.depositAddress(bsc))).error?.code,
      code,
      JSON.stringify(addresses),
    );
  }
});

test('kucoin: history status mapping (incl. the 2026-06-03 statuses), @ suffix stripped', async () => {
  const cases = [
    ['SUCCESS', 'credited'],
    ['PRE_SUCCESS', 'pending'],
    ['PROCESSING', 'pending'],
    ['WALLET_PROCESSING', 'pending'],
    ['WAIT_TRM_MGT', 'held'],
    ['TRM_MGT_REJECTED', 'held'],
    ['WAIT_RISK_MGT', 'held'],
    ['RISK_MGT_REJECTED', 'held'],
    ['ROLLBACKING', 'held'],
    ['ROLLBACK', 'failed'],
    ['FAILURE', 'failed'],
    ['NEW_THING', 'unknown'],
  ];
  for (const [status, expected] of cases) {
    const { venue } = await wiredVenue('kucoin', kucoin({ items: [item({ status })] }));
    const found = await venue.findDeposit(bsc, HASH, { since: since() });
    assert.equal(found?.status, expected, status);
    assert.equal(found.amount, '2.00000000');
    assert.equal(found.network, 'bsc');
  }
  const plain = await wiredVenue(
    'kucoin',
    kucoin({ items: [item({ walletTxId: HASH.toUpperCase().replace('0X', '0x') })] }),
  );
  assert.equal((await plain.venue.findDeposit(bsc, HASH, { since: since() })).status, 'credited');
  const typed = await wiredVenue('kucoin', kucoin({ items: [item({ status: 1 })] }));
  assert.equal(
    (await outcome(typed.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
});

test('kucoin: complete search in 1-day windows with pages; incomplete searches', async () => {
  const three = Date.now() - 3 * DAY;
  const done = await wiredVenue('kucoin', kucoin({ items: [item({ walletTxId: OTHER_HASH })] }));
  assert.equal(await done.venue.findDeposit(bsc, HASH, { since: three }), null);
  const pages = done.requests.filter((r) => r.path === DEPOSITS);
  assert.equal(pages.length, 4);
  assert.ok(
    pages.every((r) => r.query.currency === 'USDT' && Number(r.query.endAt) - Number(r.query.startAt) <= DAY),
  );

  const many = Array.from({ length: 600 }, () => item({ walletTxId: OTHER_HASH }));
  const paged = await wiredVenue(
    'kucoin',
    kucoin({ items: [...many, item({ createdAt: Date.now() - 120_000 })] }),
  );
  assert.equal((await paged.venue.findDeposit(bsc, HASH, { since: since() })).status, 'credited');
  const pageNumbers = paged.requests.filter((r) => r.path === DEPOSITS).map((r) => r.query.currentPage);
  assert.deepEqual(pageNumbers, ['1', '2']);

  const bad = await wiredVenue('kucoin', kucoin({ items: [item({ walletTxId: 7 })] }));
  assert.equal(
    (await outcome(bad.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'HISTORY_INCOMPLETE',
  );
  const noItems = await wiredVenue(
    'kucoin',
    kucoin({ depositsText: JSON.stringify(ok({ currentPage: 1, totalPage: 1 })) }),
  );
  assert.equal(
    (await outcome(noItems.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
  const noPages = await wiredVenue(
    'kucoin',
    kucoin({ depositsText: JSON.stringify(ok({ currentPage: 1, items: [] })) }),
  );
  assert.equal(
    (await outcome(noPages.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'HISTORY_INCOMPLETE',
  );
  const huge = Array.from({ length: 11_000 }, () => item({ walletTxId: OTHER_HASH }));
  const capped = await wiredVenue('kucoin', kucoin({ items: huge }));
  assert.equal(
    (await outcome(capped.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'HISTORY_INCOMPLETE',
  );
  const coin = await wiredVenue('kucoin', kucoin({ items: [item({ currency: 'USDC' })] }));
  assert.equal(
    (await outcome(coin.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
});

test('kucoin: keyCheck names the General permission', async () => {
  const routes = kucoin();
  routes[`GET ${DEPOSITS}`] = {
    status: 403,
    text: '{"code":"400007","msg":"Access denied, require more permission."}',
  };
  const { venue } = await wiredVenue('kucoin', routes);
  const got = await outcome(venue.keyCheck());
  assert.equal(got.error.code, 'KEY_CANNOT_READ');
  assert.match(got.error.message, /General/);
});

// Follow-ups, decision 1: PRE_SUCCESS is a provisional credit: pending, never credited.
test('kucoin: PRE_SUCCESS is pending and provisional; SUCCESS is credited and final', async () => {
  for (const [status, expected, provisional] of [
    ['PRE_SUCCESS', 'pending', true],
    ['SUCCESS', 'credited', undefined],
  ]) {
    const { venue } = await wiredVenue('kucoin', kucoin({ items: [item({ status })] }));
    const found = await venue.findDeposit(bsc, HASH, { since: since() });
    assert.equal(found.status, expected, status);
    assert.equal(found.provisional, provisional, status);
    assert.equal(found.exchangeStatus.raw, status);
  }
});

// Follow-ups, decision 7: a deposit with an empty or blank walletTxId is skipped and counted (null
// stays an internal transfer, skipped without counting).
test('kucoin: deposits with an empty or blank walletTxId are skipped and counted; a match still wins', async () => {
  const blank = await wiredVenue(
    'kucoin',
    kucoin({ items: [item({ walletTxId: '' }), item({ walletTxId: ' ' }), item({ walletTxId: null })] }),
  );
  assert.deepEqual(await blank.venue.findDeposit(bsc, HASH, { since: since() }), {
    notListed: true,
    withoutHash: 2,
  });
  const both = await wiredVenue('kucoin', kucoin({ items: [item({ walletTxId: '' }), item()] }));
  assert.equal((await both.venue.findDeposit(bsc, HASH, { since: since() })).status, 'credited');
});
