// Slice 2: MEXC deposit side through the real pinned ccxt (local transport), from the documented
// response shapes (GET /api/v3/capital/config/getall, /capital/deposit/address,
// /capital/deposit/hisrec; https://mexcdevelop.github.io/apidocs/spot_v3_en/).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { chooseNetwork } from '../src/venues/choose.mjs';
import { ADDRESS, DAY, HASH, OTHER_HASH, outcome, wiredVenue } from './wired.mjs';

const { bsc, arbitrum } = NETWORKS;
const CONFIG = '/api/v3/capital/config/getall';
const ADDRESSES = '/api/v3/capital/deposit/address';
const HISTORY = '/api/v3/capital/deposit/hisrec';
const NAMES = { bsc: 'BNB Smart Chain(BEP20)', arbitrum: 'Arbitrum One(ARB)' };

function networkRow(network, fields = {}) {
  return {
    coin: 'USDT',
    depositDesc: null,
    depositEnable: true,
    minConfirm: 15,
    Name: 'USDT',
    network: NAMES[network.key],
    withdrawEnable: true,
    withdrawFee: '1',
    withdrawIntegerMultiple: null,
    withdrawMax: '1000000',
    withdrawMin: '10',
    sameAddress: false,
    contract: network.usdt,
    withdrawTips: null,
    depositTips: null,
    netWork: network.ids.mexc,
    ...fields,
  };
}

function record(fields = {}) {
  return {
    amount: '2',
    coin: 'USDT',
    network: 'BSC',
    status: 5,
    address: ADDRESS,
    txId: `${HASH}:0`,
    insertTime: Date.now() - 60_000,
    unlockConfirm: '15',
    confirmTimes: '15',
    memo: '',
    ...fields,
  };
}

function mexc({ rows, addresses, records = [], historyText } = {}) {
  return {
    'GET /api/v3/defaultSymbols': { code: 200, data: [] },
    [`GET ${CONFIG}`]: [
      { coin: 'BTC', Name: 'Bitcoin', networkList: [] },
      { coin: 'USDT', Name: 'Tether', networkList: rows ?? [networkRow(bsc), networkRow(arbitrum)] },
    ],
    [`GET ${ADDRESSES}`]: (request) =>
      addresses ?? [
        { coin: 'USDT', network: 'TRC20', address: 'TXobiKkdciupZrhdvZyTSSLjE8CmZAufS', memo: null },
        { coin: 'USDT', network: request.query.network, address: ADDRESS, memo: null },
      ],
    [`GET ${HISTORY}`]:
      historyText ??
      ((request) => {
        const start = Number(request.query.startTime);
        const end = Number(request.query.endTime);
        if (end - start > 7 * DAY) return { status: 400, text: '{"code":730002,"msg":"range"}' };
        return records
          .filter((row) => row.insertTime >= start && row.insertTime <= end)
          .slice(0, Number(request.query.limit ?? 1000));
      }),
  };
}

const since = () => Date.now() - 60 * 60_000;

test('mexc: network status by the config row (netWork), contract, flags, minimum unknown, choice', async () => {
  const { venue } = await wiredVenue('mexc', mexc());
  const status = await venue.networkStatus(bsc);
  assert.deepEqual(
    [status.enabled, status.minimum.known, status.contractUnconfirmed],
    [true, false, undefined],
  );
  assert.equal((await chooseNetwork(venue)).network.key, 'bsc');
  const closed = await wiredVenue(
    'mexc',
    mexc({ rows: [networkRow(bsc, { depositEnable: false }), networkRow(arbitrum)] }),
  );
  assert.equal((await chooseNetwork(closed.venue)).network.key, 'arbitrum');
  const none = await wiredVenue('mexc', mexc({ rows: [networkRow(bsc, { depositEnable: false })] }));
  const held = await outcome(chooseNetwork(none.venue));
  assert.equal(held.error.code, 'NO_NETWORK_ENABLED');
  assert.match(held.error.message, /BNB Smart Chain \(BEP20\): .*disabled.*Arbitrum One: not listed/);

  const cases = [
    [[networkRow(bsc, { contract: `0x${'1'.repeat(40)}` })], 'CONTRACT_MISMATCH'],
    [[networkRow(bsc, { depositEnable: 'true' })], 'DEPOSIT_FLAG_UNREADABLE'],
    [[networkRow(bsc), networkRow(bsc)], 'AMBIGUOUS_ROWS'],
    [[networkRow(arbitrum)], 'NETWORK_NOT_LISTED'],
  ];
  for (const [rows, code] of cases) {
    const wired = await wiredVenue('mexc', mexc({ rows }));
    assert.equal((await outcome(wired.venue.networkStatus(bsc))).error?.code, code);
  }
  const blank = await wiredVenue('mexc', mexc({ rows: [networkRow(bsc, { contract: '' })] }));
  assert.equal((await blank.venue.networkStatus(bsc)).contractUnconfirmed, true);
});

test('mexc: deposit address matched by the config row network name; none, several, memo, wrong coin', async () => {
  const { venue, requests } = await wiredVenue('mexc', mexc());
  const read = await venue.depositAddress(arbitrum);
  assert.equal(read.address, ADDRESS);
  const asked = requests.find((r) => r.path === ADDRESSES).query;
  assert.deepEqual([asked.coin, asked.network], ['USDT', NAMES.arbitrum]);
  const row = (fields) => ({ coin: 'USDT', network: NAMES.bsc, address: ADDRESS, memo: null, ...fields });
  const cases = [
    [[], 'DEPOSIT_ADDRESS_MISSING'],
    [[row({ network: 'BSC-derived' })], 'DEPOSIT_ADDRESS_MISSING'],
    [[row(), row({ address: `0x${'2'.repeat(40)}` })], 'AMBIGUOUS_ROWS'],
    [[row({ memo: '777' })], 'MEMO_REQUIRED'],
    [[row({ coin: 'USDC' })], 'DEPOSIT_ADDRESS_MISSING'],
  ];
  for (const [addresses, code] of cases) {
    const wired = await wiredVenue('mexc', mexc({ addresses }));
    assert.equal(
      (await outcome(wired.venue.depositAddress(bsc))).error?.code,
      code,
      JSON.stringify(addresses),
    );
  }
});

test('mexc: history status mapping, integer or digit-string codes, :<digits> suffix stripped', async () => {
  const cases = [
    [5, 'credited'],
    [9, 'pending'],
    [12, 'credited'],
    ['12', 'credited'],
    [2, 'pending'],
    [3, 'pending'],
    [4, 'pending'],
    [1, 'held'],
    [6, 'held'],
    [8, 'held'],
    [11, 'held'],
    ['6', 'held'],
    [7, 'failed'],
    [10, 'failed'],
    [42, 'unknown'],
  ];
  for (const [status, expected] of cases) {
    const { venue } = await wiredVenue('mexc', mexc({ records: [record({ status })] }));
    const found = await venue.findDeposit(bsc, HASH, { since: since() });
    assert.equal(found?.status, expected, JSON.stringify(status));
    assert.equal(found.amount, '2');
  }
  for (const status of ['five', 5.5]) {
    const { venue } = await wiredVenue('mexc', mexc({ records: [record({ status })] }));
    assert.equal(
      (await outcome(venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
      'BAD_RESPONSE',
    );
  }
  const other = await wiredVenue('mexc', mexc({ records: [record({ txId: `${HASH}x` })] }));
  assert.equal(await other.venue.findDeposit(bsc, HASH, { since: since() }), null);
});

test('mexc: complete search in 7-day windows; incomplete beyond 90 days, on a full page, on a bad row', async () => {
  const twenty = Date.now() - 20 * DAY;
  const wired = await wiredVenue('mexc', mexc({ records: [record({ txId: OTHER_HASH })] }));
  assert.equal(await wired.venue.findDeposit(bsc, HASH, { since: twenty }), null);
  const pages = wired.requests.filter((r) => r.path === HISTORY);
  assert.equal(pages.length, 3);
  assert.ok(
    pages.every(
      (r) => r.query.coin === 'USDT' && Number(r.query.endTime) - Number(r.query.startTime) <= 7 * DAY,
    ),
  );
  const found = await wiredVenue('mexc', mexc({ records: [record({ insertTime: twenty + DAY })] }));
  assert.equal((await found.venue.findDeposit(bsc, HASH, { since: twenty })).status, 'credited');

  const ancient = await wiredVenue('mexc', mexc());
  const old = await outcome(ancient.venue.findDeposit(bsc, HASH, { since: Date.now() - 100 * DAY }));
  assert.equal(old.error.code, 'HISTORY_INCOMPLETE');
  assert.match(old.error.message, /90 days/);
  const full = await wiredVenue(
    'mexc',
    mexc({ records: Array.from({ length: 1000 }, () => record({ txId: OTHER_HASH })) }),
  );
  assert.equal(
    (await outcome(full.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'HISTORY_INCOMPLETE',
  );
  const bad = await wiredVenue('mexc', mexc({ records: [record({ txId: null })] }));
  assert.equal(
    (await outcome(bad.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'HISTORY_INCOMPLETE',
  );
  const notList = await wiredVenue('mexc', mexc({ historyText: '{"code":0}' }));
  assert.equal(
    (await outcome(notList.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
  const coin = await wiredVenue('mexc', mexc({ records: [record({ coin: 'USDC' })] }));
  assert.equal(
    (await outcome(coin.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
});

test('mexc: keyCheck names SPOT_WITHDRAW_READ', async () => {
  const routes = mexc();
  routes[`GET ${HISTORY}`] = {
    status: 403,
    text: '{"code":700007,"msg":"No permission to access the endpoint."}',
  };
  const { venue } = await wiredVenue('mexc', routes);
  const got = await outcome(venue.keyCheck());
  assert.equal(got.error.code, 'KEY_CANNOT_READ');
  assert.match(got.error.message, /SPOT_WITHDRAW_READ/);
});

// Repair round 1, item 5: ccxt 4.5.95's recorded MEXC history rows carry `coin` as
// `<COIN>-<network>` ("USDC-TRX"). "USDT", or "USDT-<suffix>" whose suffix is the plan's netWork id
// or its config row's network name (case-insensitive), is USDT on the plan's chain.
test('mexc: history coin "USDT" or "USDT-<plan network>"; another coin or network is BAD_RESPONSE', async () => {
  const cases = [
    ['USDT', bsc, 'credited'],
    ['USDT-BSC', bsc, 'credited'],
    ['USDT-bsc', bsc, 'credited'],
    [`USDT-${NAMES.bsc}`, bsc, 'credited'],
    ['USDT-ARB', arbitrum, 'credited'],
    ['USDT-TRX', bsc, 'BAD_RESPONSE'],
    ['USDT-ARB', bsc, 'BAD_RESPONSE'],
    ['USDC-BSC', bsc, 'BAD_RESPONSE'],
    ['USDT-', bsc, 'BAD_RESPONSE'],
    ['USDTX', bsc, 'BAD_RESPONSE'],
  ];
  for (const [coin, network, expected] of cases) {
    const { venue } = await wiredVenue(
      'mexc',
      mexc({ records: [record({ coin, network: network.ids.mexc })] }),
    );
    const got = await outcome(venue.findDeposit(network, HASH, { since: since() }));
    assert.equal(got.value?.status ?? got.error?.code, expected, `${coin}: ${got.error?.message}`);
  }
});

// Repair round 2, item 2: the whole history `coin` value is case-insensitive, the ticker included.
test('mexc: history coin is case-insensitive on the ticker too; another coin or network stays BAD_RESPONSE', async () => {
  const cases = [
    ['usdt', bsc, 'credited'],
    ['usdt-bsc', bsc, 'credited'],
    ['USdt-BSC', bsc, 'credited'],
    ['USDT-TRX', bsc, 'BAD_RESPONSE'],
    ['USDC-BSC', bsc, 'BAD_RESPONSE'],
    ['usdc-bsc', bsc, 'BAD_RESPONSE'],
    ['usdt-', bsc, 'BAD_RESPONSE'],
    ['usdtx', bsc, 'BAD_RESPONSE'],
  ];
  for (const [coin, network, expected] of cases) {
    const { venue } = await wiredVenue(
      'mexc',
      mexc({ records: [record({ coin, network: network.ids.mexc })] }),
    );
    const got = await outcome(venue.findDeposit(network, HASH, { since: since() }));
    assert.equal(got.value?.status ?? got.error?.code, expected, `${coin}: ${got.error?.message}`);
  }
});

// Follow-ups, decision 1: 9 PRE_SUCCESS is a provisional credit: pending, never credited.
test('mexc: 9 PRE_SUCCESS is pending and provisional; 5 SUCCESS and 12 COMPLETED are credited and final', async () => {
  for (const [status, expected, provisional] of [
    [9, 'pending', true],
    ['9', 'pending', true],
    [5, 'credited', undefined],
    [12, 'credited', undefined],
  ]) {
    const { venue } = await wiredVenue('mexc', mexc({ records: [record({ status })] }));
    const found = await venue.findDeposit(bsc, HASH, { since: since() });
    assert.equal(found.status, expected, JSON.stringify(status));
    assert.equal(found.provisional, provisional, JSON.stringify(status));
    assert.equal(found.exchangeStatus.raw, status);
  }
});

// Follow-ups, decision 7: a history row with an empty or blank txId is skipped and counted.
test('mexc: records with an empty or blank txId are skipped and counted; a match still wins', async () => {
  const blank = await wiredVenue('mexc', mexc({ records: [record({ txId: '' }), record({ txId: '  ' })] }));
  assert.deepEqual(await blank.venue.findDeposit(bsc, HASH, { since: since() }), {
    notListed: true,
    withoutHash: 2,
  });
  const both = await wiredVenue('mexc', mexc({ records: [record({ txId: '' }), record()] }));
  assert.equal((await both.venue.findDeposit(bsc, HASH, { since: since() })).status, 'credited');
});
