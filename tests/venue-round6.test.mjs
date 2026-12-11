// Repair round 6, venue reads through the real pinned ccxt client (raw HTTP bodies, parsed by ccxt):
// - E4: every exchange field fundkit decides on is checked against its documented JSON type as it
//   was on the wire (wire.mjs), not as ccxt handed it over. ccxt re-quotes every number of a
//   response that holds an integer above 2^53 (ccxt 4.5.95 js/src/base/Exchange.js:1137-1160), so a
//   JSON number 1 reached fundkit as the string "1". On ed50302 a Bybit `chainDeposit` sent as the
//   number 1 was read as the documented string "1" (deposits open), a numeric `depositType` 0 as
//   "normal deposit", a numeric contract suffix as a contract string, and string status codes as
//   the documented integers. Documented types: Bybit coin info
//   (https://bybit-exchange.github.io/docs/v5/asset/coin-info): chainDeposit, depositMin,
//   contractAddress strings; Bybit deposit records
//   (https://bybit-exchange.github.io/docs/v5/asset/deposit/deposit-record): status and
//   travelRuleStatus integers, depositType string; Binance deposit history
//   (https://developers.binance.com/docs/wallet/capital/deposite-history): status and
//   travelRuleStatus integers; Binance coin list: depositEnable, busy, withdrawTag booleans.
// - E5: a deposit-history page must carry a well-formed rows array (Bybit `result.rows`, Binance a
//   top-level array of rows); otherwise the read fails (BAD_RESPONSE), never "no deposit listed".
//   On ed50302 Bybit `{"retCode":0,"result":{}}` was read as an empty history.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { chooseNetwork } from '../src/venues/choose.mjs';
import { ccxtClient, createVenue } from '../src/venues/index.mjs';

const HASH = `0x${'ab'.repeat(32)}`;
const BSC_USDT = NETWORKS.bsc.usdt;
/** An integer above 2^53 somewhere else in the response: ccxt then re-quotes every number. */
const BIG = '12345678901234567890';

async function holdOf(promise) {
  try {
    await promise;
  } catch (error) {
    assert.equal(error.hold, true, `not a hold: ${error.message}`);
    return error;
  }
  return null;
}

/** A real ccxt client whose HTTP transport answers from `bodies` (path -> raw text). */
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

/** Bybit coin info for BSC; `fields` are raw JSON texts by key (they replace the defaults). */
function bybitCoins(fields = {}, { bigId = true } = {}) {
  const row = {
    chain: '"BSC"',
    contractAddress: `"${BSC_USDT}"`,
    chainDeposit: '"1"',
    depositMin: '"1"',
    ...fields,
  };
  const chain = Object.entries(row)
    .map(([key, text]) => `"${key}":${text}`)
    .join(',');
  return (
    `{"retCode":0,"retMsg":"OK","result":{"rows":[{"coin":"USDT"${bigId ? `,"id":${BIG}` : ''},` +
    `"chains":[{${chain}}]}]},"time":1}`
  );
}

/** Binance coin list for BSC; `fields` are raw JSON texts by key. */
function binanceConfig(fields = {}, { bigId = true } = {}) {
  const row = {
    network: '"BSC"',
    contractAddress: `"${BSC_USDT}"`,
    withdrawTag: 'false',
    depositEnable: 'true',
    busy: 'false',
    depositMin: '"1"',
    ...fields,
  };
  const text = Object.entries(row)
    .map(([key, value]) => `"${key}":${value}`)
    .join(',');
  return `[{"coin":"USDT"${bigId ? `,"id":${BIG}` : ''},"networkList":[{${text}}]}]`;
}

function bybitRecords(fields = {}, { bigId = true } = {}) {
  const row = {
    coin: '"USDT"',
    chain: '"BSC"',
    amount: '"2"',
    txID: `"${HASH}"`,
    status: '3',
    depositType: '"0"',
    ...fields,
  };
  const text = Object.entries(row)
    .map(([key, value]) => `"${key}":${value}`)
    .join(',');
  return `{"retCode":0,"retMsg":"OK","result":{"rows":[{${text}${bigId ? `,"id":${BIG}` : ''}}],"nextPageCursor":""},"time":1}`;
}

function binanceHistory(fields = {}, { bigId = true } = {}) {
  const row = {
    coin: '"USDT"',
    network: '"BSC"',
    amount: '"2"',
    txId: `"${HASH}"`,
    status: '1',
    travelRuleStatus: '0',
    ...fields,
  };
  const text = Object.entries(row)
    .map(([key, value]) => `"${key}":${value}`)
    .join(',');
  return `[{${text}${bigId ? `,"id":${BIG}` : ''}}]`;
}

// --- E4: Bybit chainDeposit -------------------------------------------------------------------

test('E4: Bybit chainDeposit through the real parser: only the strings "0" and "1" decide; the numbers 0 and 1 hold', async () => {
  const cases = {
    'the string "1"': { text: '"1"', enabled: true },
    'the string "0"': { text: '"0"', enabled: false },
    'the number 1': { text: '1', code: 'DEPOSIT_FLAG_UNREADABLE' },
    'the number 0': { text: '0', code: 'DEPOSIT_FLAG_UNREADABLE' },
  };
  const wrong = [];
  for (const bigId of [true, false]) {
    for (const [name, { text, enabled, code }] of Object.entries(cases)) {
      const client = await wiredClient('bybit', {
        [BYBIT_COINS]: bybitCoins({ chainDeposit: text }, { bigId }),
      });
      const venue = createVenue('bybit', client);
      const label = `${name}${bigId ? ' (re-quoted response)' : ''}`;
      if (code) {
        const error = await holdOf(venue.networkStatus(NETWORKS.bsc));
        if (error?.code !== code) wrong.push(`${label}: ${error ? error.code : 'accepted'}`);
        else {
          assert.match(error.message, /chainDeposit/, label);
          assert.match(error.message, /JSON number/, label);
          assert.match(error.message, /BNB Smart Chain/, label);
        }
        // The default choice stops on it too (it is not "disabled").
        const choice = await holdOf(chooseNetwork(venue, undefined));
        if (choice?.code !== code) wrong.push(`${label}, default choice: ${choice ? choice.code : 'chosen'}`);
      } else {
        const status = await venue.networkStatus(NETWORKS.bsc);
        if (status.enabled !== enabled) wrong.push(`${label}: enabled ${status.enabled}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

// --- E4: Binance flags (audit) ----------------------------------------------------------------

test('E4: Binance depositEnable, busy and withdrawTag through the real parser: only JSON booleans decide; numbers and strings hold', async () => {
  const flags = {
    depositEnable: { code: 'DEPOSIT_FLAG_UNREADABLE', open: 'true', closed: 'false' },
    busy: { code: 'DEPOSIT_FLAG_UNREADABLE', open: 'false', closed: 'true' },
    withdrawTag: { code: 'MEMO_FLAG_UNREADABLE', open: 'false', closed: 'true' },
  };
  const wrong = [];
  for (const bigId of [true, false]) {
    for (const [flag, { code, open, closed }] of Object.entries(flags)) {
      const venueWith = async (text) =>
        createVenue(
          'binance',
          await wiredClient('binance', { [BINANCE_CONFIG]: binanceConfig({ [flag]: text }, { bigId }) }),
        );
      const label = (text) => `${flag} ${text}${bigId ? ' (re-quoted response)' : ''}`;
      const opened = await (await venueWith(open)).networkStatus(NETWORKS.bsc);
      if (opened.enabled !== true) wrong.push(`${label(open)}: ${JSON.stringify(opened)}`);
      if (flag === 'withdrawTag') {
        const shut = await holdOf((await venueWith(closed)).networkStatus(NETWORKS.bsc));
        if (shut?.code !== 'MEMO_REQUIRED') wrong.push(`${label(closed)}: ${shut?.code ?? 'accepted'}`);
      } else {
        const status = await (await venueWith(closed)).networkStatus(NETWORKS.bsc);
        if (status.enabled !== false) wrong.push(`${label(closed)}: ${JSON.stringify(status)}`);
      }
      for (const text of ['1', '0', '"true"', '"false"', 'null']) {
        const error = await holdOf((await venueWith(text)).networkStatus(NETWORKS.bsc));
        if (error?.code !== code) wrong.push(`${label(text)}: ${error ? error.code : 'accepted'}`);
        else assert.match(error.message, new RegExp(flag), label(text));
      }
    }
  }
  assert.deepEqual(wrong, []);
});

// --- E4: contract address ---------------------------------------------------------------------

test('E4: a contract address sent as a JSON number is never matched, even when its digits end the contract', async () => {
  // 0x55d398326f99059fF775485246999027B3197955 ends in the digits 3197955: ccxt re-quotes the number
  // 3197955 to "3197955", which would match as a contract suffix.
  const wrong = [];
  for (const bigId of [true, false]) {
    const bybit = createVenue(
      'bybit',
      await wiredClient('bybit', { [BYBIT_COINS]: bybitCoins({ contractAddress: '3197955' }, { bigId }) }),
    );
    const byError = await holdOf(bybit.networkStatus(NETWORKS.bsc));
    if (byError?.code !== 'CONTRACT_MISMATCH') wrong.push(`bybit ${bigId}: ${byError?.code ?? 'accepted'}`);
    const binance = createVenue(
      'binance',
      await wiredClient('binance', {
        [BINANCE_CONFIG]: binanceConfig({ contractAddress: '3197955' }, { bigId }),
      }),
    );
    const biError = await holdOf(binance.networkStatus(NETWORKS.bsc));
    if (biError?.code !== 'CONTRACT_MISMATCH') wrong.push(`binance ${bigId}: ${biError?.code ?? 'accepted'}`);
    // Follow-ups, decision 13: a string suffix no longer matches either; only the full address does.
    const suffix = createVenue(
      'bybit',
      await wiredClient('bybit', { [BYBIT_COINS]: bybitCoins({ contractAddress: '"3197955"' }, { bigId }) }),
    );
    const suffixError = await holdOf(suffix.networkStatus(NETWORKS.bsc));
    if (suffixError?.code !== 'CONTRACT_MISMATCH') {
      wrong.push(`bybit suffix ${bigId}: ${suffixError?.code ?? 'accepted'}`);
    }
  }
  assert.deepEqual(wrong, []);
});

// --- E4: deposit record codes -----------------------------------------------------------------

// Round 13 (live check): an integer-documented code sent as a JSON string of digits reads (Bybit V5
// sends travelRuleStatus as "0"); the cases below that refused one now read it, and a
// non-numeric or fractional string still fails the read.
test('E4: Bybit deposit record codes through the real parser: integer status and travelRuleStatus (or strings of digits), string depositType; any other wire type fails the read', async () => {
  const cases = {
    'status 3, depositType "0"': { fields: {}, status: 'credited' },
    'depositType "20"': { fields: { depositType: '"20"' }, status: 'held' },
    'travelRuleStatus 1': { fields: { travelRuleStatus: '1' }, status: 'held' },
    'travelRuleStatus 0': { fields: { travelRuleStatus: '0' }, status: 'credited' },
    'depositType the number 0': { fields: { depositType: '0' }, field: 'depositType' },
    'depositType the number 20': { fields: { depositType: '20' }, field: 'depositType' },
    'status the string "3"': { fields: { status: '"3"' }, status: 'credited' },
    'status the string "3.0"': { fields: { status: '"3.0"' }, field: 'status' },
    'status 3.5': { fields: { status: '3.5' }, field: 'status' },
    'travelRuleStatus the string "0"': { fields: { travelRuleStatus: '"0"' }, status: 'credited' },
    'travelRuleStatus the string "abc"': { fields: { travelRuleStatus: '"abc"' }, field: 'travelRuleStatus' },
    'status missing': { fields: { status: undefined }, field: 'status' },
  };
  const wrong = [];
  for (const bigId of [true, false]) {
    for (const [name, { fields, status, field }] of Object.entries(cases)) {
      const raw = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
      let body = bybitRecords(raw, { bigId });
      if (Object.hasOwn(fields, 'status') && fields.status === undefined) {
        body = body.replace('"status":3,', '');
      }
      const venue = createVenue('bybit', await wiredClient('bybit', { [BYBIT_RECORDS]: body }));
      const label = `${name}${bigId ? ' (re-quoted response)' : ''}`;
      if (status) {
        const found = await venue.findDeposit(NETWORKS.bsc, HASH);
        if (found?.status !== status) wrong.push(`${label}: ${JSON.stringify(found)}`);
      } else {
        const error = await holdOf(venue.findDeposit(NETWORKS.bsc, HASH));
        if (error?.code !== 'BAD_RESPONSE') wrong.push(`${label}: ${error ? error.code : 'accepted'}`);
        else assert.match(error.message, new RegExp(field), label);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test('E4: Binance deposit history codes through the real parser: integer status and travelRuleStatus (or strings of digits); any other wire type fails the read', async () => {
  const cases = {
    'status 1': { fields: {}, status: 'credited' },
    'travelRuleStatus 1': { fields: { travelRuleStatus: '1' }, status: 'held' },
    'status the string "1"': { fields: { status: '"1"' }, status: 'credited' },
    'travelRuleStatus the string "0"': { fields: { travelRuleStatus: '"0"' }, status: 'credited' },
    'status the string "abc"': { fields: { status: '"abc"' }, field: 'status' },
    'travelRuleStatus the string "1.0"': { fields: { travelRuleStatus: '"1.0"' }, field: 'travelRuleStatus' },
    'status true': { fields: { status: 'true' }, field: 'status' },
  };
  const wrong = [];
  for (const bigId of [true, false]) {
    for (const [name, { fields, status, field }] of Object.entries(cases)) {
      const venue = createVenue(
        'binance',
        await wiredClient('binance', { [BINANCE_HISTORY]: binanceHistory(fields, { bigId }) }),
      );
      const label = `${name}${bigId ? ' (re-quoted response)' : ''}`;
      if (status) {
        const found = await venue.findDeposit(NETWORKS.bsc, HASH);
        if (found?.status !== status) wrong.push(`${label}: ${JSON.stringify(found)}`);
      } else {
        const error = await holdOf(venue.findDeposit(NETWORKS.bsc, HASH));
        if (error?.code !== 'BAD_RESPONSE') wrong.push(`${label}: ${error ? error.code : 'accepted'}`);
        else assert.match(error.message, new RegExp(field), label);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test('E4: Bybit retCode is an integer on the wire: 0 (re-quoted or not) and, since round 13, the string "0" read; "abc" does not', async () => {
  for (const bigId of [true, false]) {
    const ok = createVenue(
      'bybit',
      await wiredClient('bybit', { [BYBIT_RECORDS]: bybitRecords({}, { bigId }) }),
    );
    assert.equal((await ok.findDeposit(NETWORKS.bsc, HASH)).status, 'credited');
    const quoted = bybitRecords({}, { bigId }).replace('"retCode":0', '"retCode":"0"');
    const digits = createVenue('bybit', await wiredClient('bybit', { [BYBIT_RECORDS]: quoted }));
    assert.equal((await digits.findDeposit(NETWORKS.bsc, HASH)).status, 'credited');
    // ccxt's own error check fails every retCode but "0" before fundkit reads the response (its
    // error names the body); fundkit's own BAD_RESPONSE for "abc" is tested on the fake client in
    // venues.test.mjs.
    const word = bybitRecords({}, { bigId }).replace('"retCode":0', '"retCode":"abc"');
    const venue = createVenue('bybit', await wiredClient('bybit', { [BYBIT_RECORDS]: word }));
    await assert.rejects(venue.findDeposit(NETWORKS.bsc, HASH), /retCode/, `bigId ${bigId}`);
  }
});

// --- E5: history pages must carry rows --------------------------------------------------------

test('E5: a deposit-history page without a well-formed rows array fails the read (BAD_RESPONSE), never "no deposit"', async () => {
  const bybitBodies = {
    'result {} (no rows)': '{"retCode":0,"retMsg":"OK","result":{},"time":1}',
    'rows null': '{"retCode":0,"retMsg":"OK","result":{"rows":null,"nextPageCursor":""},"time":1}',
    'rows an object': '{"retCode":0,"retMsg":"OK","result":{"rows":{},"nextPageCursor":""},"time":1}',
    'a row that is not an object':
      '{"retCode":0,"retMsg":"OK","result":{"rows":[1],"nextPageCursor":""},"time":1}',
  };
  const wrong = [];
  for (const [name, text] of Object.entries(bybitBodies)) {
    const venue = createVenue('bybit', await wiredClient('bybit', { [BYBIT_RECORDS]: text }));
    const error = await holdOf(venue.findDeposit(NETWORKS.bsc, HASH));
    if (error?.code !== 'BAD_RESPONSE') {
      wrong.push(`bybit ${name}: ${error ? error.code : 'read as no deposit'}`);
    }
  }
  const binanceBodies = {
    'an object': '{}',
    'an object with rows': '{"rows":[]}',
    null: 'null',
    'a row that is not an object': '[1]',
  };
  for (const [name, text] of Object.entries(binanceBodies)) {
    const venue = createVenue('binance', await wiredClient('binance', { [BINANCE_HISTORY]: text }));
    const error = await holdOf(venue.findDeposit(NETWORKS.bsc, HASH)).catch((thrown) => thrown);
    if (error?.code !== 'BAD_RESPONSE') {
      wrong.push(`binance ${name}: ${error ? `${error.code} ${error.message}` : 'read as no deposit'}`);
    }
  }
  assert.deepEqual(wrong, []);
  // A valid empty history is "no deposit" (null) on both.
  const emptyBybit = createVenue(
    'bybit',
    await wiredClient('bybit', {
      [BYBIT_RECORDS]: '{"retCode":0,"retMsg":"OK","result":{"rows":[],"nextPageCursor":""},"time":1}',
    }),
  );
  assert.equal(await emptyBybit.findDeposit(NETWORKS.bsc, HASH), null);
  const emptyBinance = createVenue('binance', await wiredClient('binance', { [BINANCE_HISTORY]: '[]' }));
  assert.equal(await emptyBinance.findDeposit(NETWORKS.bsc, HASH), null);
});
