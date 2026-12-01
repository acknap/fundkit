// Review round 5, venue reads:
// - R2-5: a credited amount is read only as a decimal string from the raw row; missing or invalid ->
//   `amount: null` with `amountUnavailable` and the reason, never the text "undefined" or "null".
//   On 9dcf021 String(row.amount) gave "undefined".
// - R2-6 (I5 at the ccxt boundary): the wire type of every exchange amount fundkit uses (minimum,
//   dust, credited amount) is taken from the raw HTTP response text, through the real pinned ccxt
//   client. A JSON number holds even when ccxt turned it into a string (it re-quotes every number of
//   a response that holds an integer above 2^53: ccxt 4.5.85 js/src/base/Exchange.js:1133-1156 and
//   1228-1235). On 9dcf021 `0.5000000000000000001` sent as a JSON number was accepted.
// - R2-7: only an explicit documented "disabled" value skips a network in the default choice; an
//   unreadable deposit-enable flag holds, naming the network and the field. On 9dcf021 Binance
//   `depositEnable: null` and Bybit `chainDeposit: null` were skipped as disabled.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { chooseNetwork } from '../src/venues/choose.mjs';
import { ccxtClient, createVenue } from '../src/venues/index.mjs';
import { binanceDeposit, bybitDeposit, fakeBinanceClient, fakeBybitClient } from './fakes.mjs';

const HASH = `0x${'ab'.repeat(32)}`;
const BSC_USDT = NETWORKS.bsc.usdt;

async function holdOf(promise) {
  try {
    await promise;
  } catch (error) {
    assert.equal(error.hold, true, `not a hold: ${error.message}`);
    return error;
  }
  return null;
}

// --- R2-5: credited amount ---------------------------------------------------------------------

const AMOUNTS = {
  'a decimal string': { raw: '2.5', amount: '2.5' },
  missing: { raw: undefined, amount: null, reason: /missing/ },
  null: { raw: null, amount: null, reason: /null/ },
  'a JSON number': { raw: 2, amount: null, reason: /JSON number/ },
  'an exponent string': { raw: '1e3', amount: null, reason: /not a plain decimal/ },
  'an empty string': { raw: '', amount: null, reason: /not a plain decimal/ },
};

for (const exchange of ['binance', 'bybit']) {
  test(`${exchange}: the credited amount is a decimal string from the row, else null with amountUnavailable`, async () => {
    for (const [name, { raw, amount, reason }] of Object.entries(AMOUNTS)) {
      const row =
        exchange === 'binance'
          ? binanceDeposit({ txId: HASH, status: 1 })
          : bybitDeposit({ txID: HASH, status: 3 });
      if (raw === undefined) delete row.amount;
      else row.amount = raw;
      const client =
        exchange === 'binance'
          ? fakeBinanceClient({ deposits: [row] })
          : fakeBybitClient({ deposits: [row] });
      const found = await createVenue(exchange, client).findDeposit(NETWORKS.bsc, HASH);
      assert.equal(found.status, 'credited', name);
      assert.equal(found.amount, amount, `${name}: ${JSON.stringify(found)}`);
      assert.notEqual(found.amount, 'undefined');
      assert.notEqual(found.amount, 'null');
      if (reason) {
        assert.match(found.amountUnavailable, reason, name);
        assert.match(found.amountUnavailable, /amount/, name);
      } else {
        assert.equal(found.amountUnavailable, undefined, name);
      }
    }
  });
}

// --- R2-7: deposit-enable flags ----------------------------------------------------------------

const FLAGS = {
  binance: {
    fake: fakeBinanceClient,
    key: 'networks',
    field: 'depositEnable',
    disabled: false,
    unreadable: { null: null, missing: undefined, 'the string "true"': 'true', 'the number 1': 1 },
  },
  bybit: {
    fake: fakeBybitClient,
    key: 'chains',
    field: 'chainDeposit',
    disabled: '0',
    unreadable: { null: null, missing: undefined, 'the number 1': 1, 'an empty string': '', '"2"': '2' },
  },
};

for (const [exchange, f] of Object.entries(FLAGS)) {
  test(`${exchange}: an unreadable ${f.field} holds (named), only the documented disabled value is skipped`, async () => {
    const venueWith = (value) => {
      const bsc = { [f.field]: value };
      const client = f.fake({
        [f.key]: { bsc, arbitrum: { [f.field]: exchange === 'binance' ? true : '1' } },
      });
      if (value === undefined) {
        // The field absent from the row.
        const original =
          client[exchange === 'binance' ? 'sapiGetCapitalConfigGetall' : 'privateGetV5AssetCoinQueryInfo'];
        const name = exchange === 'binance' ? 'sapiGetCapitalConfigGetall' : 'privateGetV5AssetCoinQueryInfo';
        client[name] = async (...args) => {
          const answer = await original(...args);
          const rows = exchange === 'binance' ? answer[0].networkList : answer.result.rows[0].chains;
          for (const row of rows) if (row.network === 'BSC' || row.chain === 'BSC') delete row[f.field];
          return answer;
        };
      }
      return createVenue(exchange, client);
    };
    // The documented disabled value: skipped in the default choice, Arbitrum chosen.
    const skipped = await chooseNetwork(venueWith(f.disabled), undefined);
    assert.equal(skipped.network.key, 'arbitrum');
    for (const [name, value] of Object.entries(f.unreadable)) {
      const error = await holdOf(chooseNetwork(venueWith(value), undefined));
      assert.ok(error, `${name}: the default choice went on to ${JSON.stringify(error)}`);
      assert.equal(error.code, 'DEPOSIT_FLAG_UNREADABLE', `${name}: ${error.message}`);
      assert.match(error.message, new RegExp(f.field), name);
      assert.match(error.message, /BNB Smart Chain|BSC/, name);
      const named = await holdOf(chooseNetwork(venueWith(value), 'bsc'));
      assert.equal(named?.code, 'DEPOSIT_FLAG_UNREADABLE', name);
    }
  });
}

// --- R2-6: wire types through the real pinned ccxt client --------------------------------------

/**
 * A real ccxt client from fundkit's own factory whose HTTP transport answers from `bodies` (path ->
 * raw response text) instead of the network: ccxt parses the text itself.
 */
async function wiredClient(exchange, bodies) {
  const client = await ccxtClient(exchange, { apiKey: 'k'.repeat(16), secret: 's'.repeat(16) });
  client.fetchImplementation = async (url) => {
    const { pathname } = new URL(url);
    const text = bodies[pathname];
    if (text === undefined) throw new Error(`unexpected request ${pathname}`);
    return new Response(text, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return client;
}

const BINANCE_CONFIG = '/sapi/v1/capital/config/getall';
const BINANCE_HISTORY = '/sapi/v1/capital/deposit/hisrec';
const BYBIT_COINS = '/v5/asset/coin/query-info';
const BYBIT_RECORDS = '/v5/asset/deposit/query-record';

/** The raw JSON text of a field: `value` is inserted as written (undefined: the field is absent). */
const field = (name, value) => (value === undefined ? '' : `,"${name}":${value}`);

function binanceConfig({ depositMin, depositDust, bigId = false }) {
  return (
    `[{"coin":"USDT"${bigId ? ',"id":12345678901234567890' : ''},"networkList":[{"network":"BSC",` +
    `"contractAddress":"${BSC_USDT}","withdrawTag":false,"depositEnable":true,"busy":false` +
    `${field('depositMin', depositMin)}${field('depositDust', depositDust)}}]}]`
  );
}
function bybitCoins({ depositMin, bigId = false }) {
  return (
    `{"retCode":0,"retMsg":"OK","result":{"rows":[{"coin":"USDT"${bigId ? ',"id":12345678901234567890' : ''},` +
    `"chains":[{"chain":"BSC","contractAddress":"${BSC_USDT}","chainDeposit":"1"${field('depositMin', depositMin)}}]}]},"time":1}`
  );
}
function binanceHistory({ amount, bigId = false }) {
  return `[{"coin":"USDT","network":"BSC","status":1,"txId":"${HASH}"${bigId ? ',"id":12345678901234567890' : ''}${field('amount', amount)}}]`;
}
function bybitRecords({ amount, bigId = false }) {
  return (
    `{"retCode":0,"retMsg":"OK","result":{"rows":[{"coin":"USDT","chain":"BSC","status":3,"txID":"${HASH}"` +
    `${bigId ? ',"id":12345678901234567890' : ''}${field('amount', amount)}}],"nextPageCursor":""},"time":1}`
  );
}

/** Wire forms of an amount: the text written into the body, and what fundkit must make of it. */
const WIRE = {
  'a decimal string': { text: '"0.5000000000000000001"', ok: '0.5000000000000000001' },
  'a JSON number with 20 digits': { text: '0.5000000000000000001' },
  'a plain JSON number': { text: '0.5' },
  'an exponent JSON number': { text: '5e-1' },
  missing: { text: undefined, absent: true },
};

for (const bigId of [false, true]) {
  const variant = bigId
    ? ' (the response also holds an integer above 2^53, so ccxt re-quotes its numbers)'
    : '';

  test(`real ccxt clients: the minimum's wire type decides${variant}`, async () => {
    for (const exchange of ['binance', 'bybit']) {
      for (const [name, { text, ok, absent }] of Object.entries(WIRE)) {
        const bodies =
          exchange === 'binance'
            ? { [BINANCE_CONFIG]: binanceConfig({ depositMin: text, bigId }) }
            : { [BYBIT_COINS]: bybitCoins({ depositMin: text, bigId }) };
        const venue = createVenue(exchange, await wiredClient(exchange, bodies));
        const label = `${exchange} depositMin ${name}`;
        if (ok) {
          const status = await venue.networkStatus(NETWORKS.bsc);
          assert.deepEqual([status.minimum.known, status.minimum.value], [true, ok], label);
        } else if (absent) {
          const status = await venue.networkStatus(NETWORKS.bsc);
          assert.equal(status.minimum.known, false, label);
        } else {
          const error = await holdOf(venue.networkStatus(NETWORKS.bsc));
          assert.equal(
            error?.code,
            'DEPOSIT_MINIMUM_UNREADABLE',
            `${label}: ${error?.message ?? 'accepted'}`,
          );
          assert.match(error.message, /JSON number/, label);
        }
      }
    }
  });

  test(`real ccxt client: Binance depositDust's wire type decides${variant}`, async () => {
    for (const [name, { text, ok, absent }] of Object.entries(WIRE)) {
      const venue = createVenue(
        'binance',
        await wiredClient('binance', { [BINANCE_CONFIG]: binanceConfig({ depositDust: text, bigId }) }),
      );
      const label = `depositDust ${name}`;
      if (ok) {
        assert.equal((await venue.networkStatus(NETWORKS.bsc)).dust.value, ok, label);
      } else if (absent) {
        assert.equal((await venue.networkStatus(NETWORKS.bsc)).dust, null, label);
      } else {
        const error = await holdOf(venue.networkStatus(NETWORKS.bsc));
        assert.equal(error?.code, 'DEPOSIT_DUST_UNREADABLE', `${label}: ${error?.message ?? 'accepted'}`);
      }
    }
  });

  test(`real ccxt clients: the credited amount's wire type decides${variant}`, async () => {
    for (const exchange of ['binance', 'bybit']) {
      for (const [name, { text, ok }] of Object.entries(WIRE)) {
        const bodies =
          exchange === 'binance'
            ? { [BINANCE_HISTORY]: binanceHistory({ amount: text, bigId }) }
            : { [BYBIT_RECORDS]: bybitRecords({ amount: text, bigId }) };
        const venue = createVenue(exchange, await wiredClient(exchange, bodies));
        const found = await venue.findDeposit(NETWORKS.bsc, HASH);
        const label = `${exchange} amount ${name}`;
        assert.equal(found.status, 'credited', label);
        if (ok) {
          assert.equal(found.amount, ok, label);
        } else {
          assert.equal(found.amount, null, `${label}: ${JSON.stringify(found)}`);
          assert.match(found.amountUnavailable, text === undefined ? /missing/ : /JSON number/, label);
        }
      }
    }
  });
}
