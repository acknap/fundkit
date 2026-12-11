// Follow-ups after slice 2 (spec v2): exchange-side decisions that are checked without a chain.
// Decision 7 (Binance, Bybit; the other exchanges in their own venue test files), 8, 9, 11, 13,
// 15 and 16.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { planMinimum } from '../src/plan.mjs';
import { contractMatches, creditedAmount, historySearch, thresholdFrom } from '../src/venues/common.mjs';
import { ccxtClient, createVenue } from '../src/venues/index.mjs';
import { binanceDeposit, bybitDeposit, fakeBinanceClient, fakeBybitClient } from './fakes.mjs';
import { ADDRESS, HASH, outcome, wiredVenue } from './wired.mjs';

const { bsc, arbitrum } = NETWORKS;

// --- Decision 7: an empty or blank transaction hash ---------------------------------------------

test('decision 7: historySearch skips a row with an empty or blank hash and counts it; a match still wins', () => {
  const search = historySearch(HASH, 'txId');
  assert.equal(search.look([{ txId: '' }, { txId: '   ' }, { txId: '\t' }]), undefined);
  assert.equal(search.unreadable(), null);
  assert.equal(search.withoutHash(), 3);
  assert.deepEqual(search.none(), { notListed: true, withoutHash: 3 });
  const found = search.look([{ txId: '' }, { txId: HASH }]);
  assert.equal(found.txId, HASH);
  // A completed search without such rows is still a plain "not listed".
  const clean = historySearch(HASH, 'txId');
  assert.equal(clean.look([{ txId: `0x${'ab'.repeat(32)}` }]), undefined);
  assert.equal(clean.none(), null);
});

test('decision 7: Binance and Bybit histories with records without a hash answer notListed with the count', async () => {
  const binance = fakeBinanceClient({
    deposits: [binanceDeposit({ txId: '' }), binanceDeposit({ txId: ' ' })],
  });
  assert.deepEqual(await createVenue('binance', binance).findDeposit(bsc, HASH), {
    notListed: true,
    withoutHash: 2,
  });
  const bybit = fakeBybitClient({ deposits: [bybitDeposit({ txID: '' })] });
  assert.deepEqual(await createVenue('bybit', bybit).findDeposit(bsc, HASH), {
    notListed: true,
    withoutHash: 1,
  });
  const matched = fakeBybitClient({ deposits: [bybitDeposit({ txID: '' }), bybitDeposit({ txID: HASH })] });
  assert.equal((await createVenue('bybit', matched).findDeposit(bsc, HASH)).status, 'credited');
  assert.equal(await createVenue('bybit', fakeBybitClient()).findDeposit(bsc, HASH), null);
});

// --- Decision 8: MEXC case folding is ASCII only ------------------------------------------------

test('decision 8: MEXC history coin matching folds ASCII only; ſ, ı and ﬀ no longer match', async () => {
  const route = (coin) => ({
    'GET /api/v3/defaultSymbols': { code: 200, data: [] },
    'GET /api/v3/capital/config/getall': [
      {
        coin: 'USDT',
        Name: 'Tether',
        networkList: [
          {
            coin: 'USDT',
            network: 'BNB Smart Chain(BEP20)',
            netWork: 'BSC',
            depositEnable: true,
            contract: bsc.usdt,
          },
          {
            coin: 'USDT',
            network: 'Arbitrum Oﬀ(ARB)',
            netWork: 'ARB',
            depositEnable: true,
            contract: arbitrum.usdt,
          },
        ],
      },
    ],
    'GET /api/v3/capital/deposit/hisrec': [
      { amount: '2', coin, network: 'BSC', status: 5, txId: `${HASH}:0`, insertTime: Date.now() - 60_000 },
    ],
  });
  const since = Date.now() - 60 * 60_000;
  for (const [coin, network, expected] of [
    ['usdt-bsc', bsc, 'credited'],
    ['USDT-Bsc', bsc, 'credited'],
    ['uſdt', bsc, 'BAD_RESPONSE'],
    ['USDT-BſC', bsc, 'BAD_RESPONSE'],
    ['USDT-bſc', bsc, 'BAD_RESPONSE'],
    ['USDT-arbitrum oﬀ(arb)', arbitrum, 'credited'],
    ['USDT-ARBITRUM OFF(ARB)', arbitrum, 'BAD_RESPONSE'],
    ['USDT-ARBıTRUM Oﬀ(ARB)', arbitrum, 'BAD_RESPONSE'],
  ]) {
    const { venue } = await wiredVenue('mexc', route(coin));
    const got = await outcome(venue.findDeposit(network, HASH, { since }));
    assert.equal(got.value?.status ?? got.error?.code, expected, `${coin}: ${got.error?.message}`);
  }
});

// --- Decision 9: the exchange name once ---------------------------------------------------------

test('decision 9: thresholdFrom and creditedAmount name the exchange once', () => {
  const missing = creditedAmount({}, 'MEXC deposit history amount', { venue: 'MEXC' });
  assert.equal(missing.amountUnavailable, 'MEXC deposit history amount is missing from the deposit record');
  const number = creditedAmount({ amount: 2 }, 'Gate deposit record amount', { venue: 'Gate' });
  assert.match(number.amountUnavailable, /^Gate deposit record amount is a JSON number/);
  // A field label without the exchange name still gets it once.
  assert.match(creditedAmount({}, 'amount', { venue: 'OKX' }).amountUnavailable, /^OKX amount is missing/);
  assert.throws(
    () =>
      thresholdFrom({ depositDust: 0.01 }, 'depositDust', 'Binance networkList depositDust', {
        venue: 'Binance',
        network: bsc,
        code: 'DEPOSIT_DUST_UNREADABLE',
      }),
    (error) =>
      error.code === 'DEPOSIT_DUST_UNREADABLE' &&
      error.message.startsWith('Binance networkList depositDust for USDT on') &&
      !error.message.includes('Binance Binance'),
  );
});

// --- Decision 11: a published minimum of zero ---------------------------------------------------

test('decision 11: a published minimum of "0" is shown as no minimum above zero', () => {
  const zero = planMinimum({ known: true, value: '0', field: 'Bybit coin info chains[].depositMin' });
  assert.equal(
    zero.text,
    'Destination deposit minimum: no minimum above zero published (Bybit coin info chains[].depositMin: 0).',
  );
  assert.deepEqual([zero.known, zero.value], [true, '0']);
  assert.equal(
    planMinimum({ known: true, value: '0.00', field: 'OKX currencies minDep' }).text,
    'Destination deposit minimum: no minimum above zero published (OKX currencies minDep: 0.00).',
  );
  assert.equal(
    planMinimum({ known: true, value: '1', field: 'min_deposit_amount' }).text,
    'Destination deposit minimum: 1 USDT (min_deposit_amount).',
  );
});

// --- Decision 13: the full contract address -----------------------------------------------------

test('decision 13: a contract matches only as the full address; the suffix rule is only for OKX ctAddr', () => {
  const full = { contract: bsc.usdt.toLowerCase() };
  assert.equal(contractMatches(bsc, full, 'contract'), true);
  assert.equal(
    contractMatches(bsc, { contract: bsc.usdt.toUpperCase().replace('0X', '0x') }, 'contract'),
    true,
  );
  for (const value of [bsc.usdt.slice(-6), bsc.usdt.slice(2), bsc.usdt.slice(-39), `${bsc.usdt}0`]) {
    assert.equal(contractMatches(bsc, { contract: value }, 'contract'), false, value);
  }
  // OKX ctAddr: the full address or a suffix of at least 6 characters.
  assert.equal(contractMatches(bsc, { ctAddr: bsc.usdt.slice(-6) }, 'ctAddr', { suffix: true }), true);
  assert.equal(contractMatches(bsc, { ctAddr: bsc.usdt }, 'ctAddr', { suffix: true }), true);
  assert.equal(contractMatches(bsc, { ctAddr: bsc.usdt.slice(-5) }, 'ctAddr', { suffix: true }), false);
});

test('decision 13: Binance and Bybit coin rows with only a contract suffix are CONTRACT_MISMATCH', async () => {
  const binance = fakeBinanceClient({ networks: { bsc: { contractAddress: bsc.usdt.slice(-6) } } });
  assert.equal(
    (await outcome(createVenue('binance', binance).networkStatus(bsc))).error?.code,
    'CONTRACT_MISMATCH',
  );
  const bybit = fakeBybitClient({
    chains: { bsc: { chainDeposit: '1', depositMin: '0', contractAddress: bsc.usdt.slice(-12) } },
  });
  assert.equal(
    (await outcome(createVenue('bybit', bybit).networkStatus(bsc))).error?.code,
    'CONTRACT_MISMATCH',
  );
  // The full address in either letter case matches.
  const upper = fakeBybitClient({
    chains: { bsc: { chainDeposit: '1', depositMin: '0', contractAddress: bsc.usdt.toLowerCase() } },
  });
  assert.equal((await createVenue('bybit', upper).networkStatus(bsc)).enabled, true);
});

// --- Decision 15: Bybit retCode -----------------------------------------------------------------

test('decision 15: Bybit retCode is success only for 0 or "0"; "00" is not; travelRuleStatus null holds', async () => {
  for (const [retCode, ok] of [
    [0, true],
    ['0', true],
    ['00', false],
    ['000', false],
    [1, false],
  ]) {
    const client = fakeBybitClient();
    client.privateGetV5UserQueryApi = async () => ({ retCode, retMsg: 'OK', result: client.state.apiInfo });
    const got = await outcome(createVenue('bybit', client).keyCheck());
    if (ok) assert.equal(got.error, undefined, `retCode ${JSON.stringify(retCode)}`);
    else assert.equal(got.error?.code, 'BAD_RESPONSE', `retCode ${JSON.stringify(retCode)}`);
  }
  const nullRule = fakeBybitClient({
    deposits: [{ ...bybitDeposit({ txID: HASH }), travelRuleStatus: null }],
  });
  const held = await outcome(createVenue('bybit', nullRule).findDeposit(bsc, HASH));
  assert.equal(held.error?.code, 'BAD_RESPONSE');
  assert.equal(held.error?.hold, true);
});

// --- Decision 16: Binance isDefault -------------------------------------------------------------

test('decision 16: only the integer 1 marks the default Binance address: 2, "2" and "01" do not; two rows', async () => {
  const OTHER = `0x${'34'.repeat(20)}`;
  const run = async (rows) => {
    const client = await ccxtClient('binance', { apiKey: 'k'.repeat(16), secret: 's'.repeat(16) });
    client.fetchImplementation = async (url) => {
      const { pathname } = new URL(url);
      if (pathname !== '/sapi/v1/capital/deposit/address/list') throw new Error(`unexpected ${pathname}`);
      return new Response(rows, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    client.fetchDepositAddress = async () => ({
      currency: 'USDT',
      network: bsc.ccxtCode,
      address: ADDRESS,
      info: { address: ADDRESS, tag: '' },
    });
    return outcome(createVenue('binance', client).depositAddress(bsc));
  };
  const row = (address, isDefault) =>
    `{"coin":"ETH","address":"${address}","tag":"","isDefault":${isDefault}}`;
  for (const isDefault of ['2', '"2"', '"01"']) {
    const got = await run(`[${row(ADDRESS, isDefault)}]`);
    assert.equal(got.error?.code, 'NETWORK_NOT_LISTED', `isDefault ${isDefault}: ${JSON.stringify(got)}`);
  }
  // Two rows: the one with isDefault 1 is the default, whatever the other row holds.
  for (const other of ['0', '2', '"01"', '"2"']) {
    const got = await run(`[${row(OTHER, other)},${row(ADDRESS, '1')}]`);
    assert.equal(
      got.value?.address,
      ADDRESS,
      `other row isDefault ${other}: ${JSON.stringify(got.error?.message)}`,
    );
  }
  // Two rows both marked 1 stay ambiguous.
  assert.equal((await run(`[${row(OTHER, '1')},${row(ADDRESS, '1')}]`)).error?.code, 'AMBIGUOUS_ROWS');
});
