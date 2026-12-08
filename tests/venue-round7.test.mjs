// Repair round 7, venue reads through the real pinned ccxt client (raw HTTP bodies, parsed by ccxt):
// - F7: an integer-documented code is accepted only when its token on the wire has integer syntax
//   (no fraction, no exponent). JSON.parse turns `1.00000000000000001` into the number 1, so on
//   670d068 Binance `status: 1.00000000000000001` was read as status 1 (credited).
// - F5: a deposit-history search ends in one of three outcomes: a matching record, a completed
//   search without one (null), or an incomplete search (HISTORY_INCOMPLETE): a row whose
//   transaction-hash field is unreadable, the page cap reached while more pages remain (a Bybit
//   cursor left, a full last Binance page). On 670d068 every incomplete search was read as "no
//   deposit" (null), which beside a reverted receipt made topup_status `failed`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { ccxtClient, createVenue } from '../src/venues/index.mjs';

const HASH = `0x${'ab'.repeat(32)}`;
const OTHER = `0x${'cd'.repeat(32)}`;
const BIG = '12345678901234567890';
const BINANCE_HISTORY = '/sapi/v1/capital/deposit/hisrec';
const BYBIT_RECORDS = '/v5/asset/deposit/query-record';

async function outcome(promise) {
  try {
    return { value: await promise };
  } catch (error) {
    return { error };
  }
}

/**
 * A real ccxt client whose HTTP transport answers from `bodies` (path -> raw text, or a function of
 * the request URL returning it). `requests` counts the requests per path.
 */
async function wiredClient(exchange, bodies) {
  const client = await ccxtClient(exchange, { apiKey: 'k'.repeat(16), secret: 's'.repeat(16) });
  // No client-side rate limiting between the fake responses (the page-cap cases make 41 requests).
  client.enableRateLimit = false;
  const requests = {};
  client.fetchImplementation = async (url) => {
    const parsed = new URL(url);
    const entry = bodies[parsed.pathname];
    if (entry === undefined) throw new Error(`unexpected request ${parsed.pathname}`);
    requests[parsed.pathname] = (requests[parsed.pathname] ?? 0) + 1;
    const text = typeof entry === 'function' ? entry(parsed) : entry;
    return new Response(text, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { client, requests };
}

const fieldsText = (row) =>
  Object.entries(row)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `"${key}":${value}`)
    .join(',');

function binanceRow(fields = {}) {
  return `{${fieldsText({
    coin: '"USDT"',
    network: '"BSC"',
    amount: '"2"',
    txId: `"${HASH}"`,
    status: '1',
    travelRuleStatus: '0',
    ...fields,
  })}}`;
}

function bybitRow(fields = {}) {
  return `{${fieldsText({
    coin: '"USDT"',
    chain: '"BSC"',
    amount: '"2"',
    txID: `"${HASH}"`,
    status: '3',
    depositType: '"0"',
    ...fields,
  })}}`;
}

const bybitPage = (rows, cursor = '', { bigId = false } = {}) =>
  `{"retCode":0,"retMsg":"OK","result":{"rows":[${rows.join(',')}],"nextPageCursor":"${cursor}"}${
    bigId ? `,"id":${BIG}` : ''
  },"time":1}`;

// --- F7 ---------------------------------------------------------------------------------------

test('F7: Binance status 1.00000000000000001 through the real parser is a read failure, never credited; status 1 is credited', async () => {
  const wrong = [];
  for (const bigId of [true, false]) {
    const suffix = bigId ? `,{"id":${BIG},"coin":"BTC","txId":"x","status":0}` : '';
    const read = async (fields) => {
      const { client } = await wiredClient('binance', {
        [BINANCE_HISTORY]: `[${binanceRow(fields)}${suffix}]`,
      });
      return outcome(createVenue('binance', client).findDeposit(NETWORKS.bsc, HASH));
    };
    const label = bigId ? ' (re-quoted response)' : '';
    const one = await read({});
    if (one.value?.status !== 'credited') wrong.push(`status 1${label}: ${JSON.stringify(one)}`);
    for (const [name, fields] of Object.entries({
      'status 1.00000000000000001': { status: '1.00000000000000001' },
      'status 1.0': { status: '1.0' },
      'status 1e0': { status: '1e0' },
      'travelRuleStatus 0.0': { travelRuleStatus: '0.0' },
    })) {
      const got = await read(fields);
      if (got.error?.code !== 'BAD_RESPONSE') {
        wrong.push(`${name}${label}: ${got.error ? got.error.code : JSON.stringify(got.value)}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test('F7: Bybit status 3.000000000000000001 and retCode 0.0 through the real parser are read failures; status 3 is credited', async () => {
  const wrong = [];
  for (const bigId of [true, false]) {
    const read = async (text) => {
      const { client } = await wiredClient('bybit', { [BYBIT_RECORDS]: text });
      return outcome(createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH));
    };
    const label = bigId ? ' (re-quoted response)' : '';
    const ok = await read(bybitPage([bybitRow()], '', { bigId }));
    if (ok.value?.status !== 'credited') wrong.push(`status 3${label}: ${JSON.stringify(ok)}`);
    const cases = {
      'status 3.000000000000000001': bybitPage([bybitRow({ status: '3.000000000000000001' })], '', { bigId }),
      'travelRuleStatus 0.0': bybitPage([bybitRow({ travelRuleStatus: '0.0' })], '', { bigId }),
      'retCode 0.0': bybitPage([bybitRow()], '', { bigId }).replace('"retCode":0', '"retCode":0.0'),
    };
    for (const [name, text] of Object.entries(cases)) {
      const got = await read(text);
      // A read failure. For retCode in a re-quoted response ccxt's own error check already fails
      // the call ("0.0" is not "0"), with ccxt's error; every other case is fundkit's BAD_RESPONSE.
      const failure = name.startsWith('retCode') ? got.error : got.error?.code === 'BAD_RESPONSE';
      if (!failure) wrong.push(`${name}${label}: ${got.error ? got.error.code : JSON.stringify(got.value)}`);
    }
  }
  assert.deepEqual(wrong, []);
});

// --- F5 ---------------------------------------------------------------------------------------

test('F5: Bybit history with a row whose txID is missing (or not a string) is incomplete, never "no deposit"', async () => {
  for (const txID of [undefined, '123', 'null']) {
    const page = bybitPage([bybitRow({ txID, amount: '"5"' })]);
    const { client } = await wiredClient('bybit', { [BYBIT_RECORDS]: page });
    const got = await outcome(createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH));
    assert.equal(got.error?.code, 'HISTORY_INCOMPLETE', `txID ${txID}: ${JSON.stringify(got)}`);
    assert.match(got.error.message, /txID/);
  }
  // The matching record is still found beside such a row.
  const { client } = await wiredClient('bybit', {
    [BYBIT_RECORDS]: bybitPage([bybitRow({ txID: undefined }), bybitRow()]),
  });
  assert.equal((await createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH)).status, 'credited');
});

test('F5: Bybit history with a cursor on every page up to the page cap is incomplete, never "no deposit"', async () => {
  const { client, requests } = await wiredClient('bybit', {
    [BYBIT_RECORDS]: (url) => {
      const cursor = Number(url.searchParams.get('cursor') ?? 0);
      return bybitPage([bybitRow({ txID: `"${OTHER}"` })], String(cursor + 1));
    },
  });
  const got = await outcome(createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH));
  assert.equal(got.error?.code, 'HISTORY_INCOMPLETE', JSON.stringify(got));
  assert.match(got.error.message, /page/);
  assert.equal(requests[BYBIT_RECORDS], 1 + 40, 'the txID query and the 40-page cap');
});

test('F5: Binance history whose last page at the page cap is full is incomplete, never "no deposit"', async () => {
  const fullPage = `[${Array.from({ length: 1000 }, () => binanceRow({ txId: `"${OTHER}"` })).join(',')}]`;
  const { client, requests } = await wiredClient('binance', {
    [BINANCE_HISTORY]: (url) => (url.searchParams.get('txId') ? '[]' : fullPage),
  });
  const got = await outcome(createVenue('binance', client).findDeposit(NETWORKS.bsc, HASH));
  assert.equal(got.error?.code, 'HISTORY_INCOMPLETE', JSON.stringify(got.error ?? got.value));
  assert.equal(requests[BINANCE_HISTORY], 1 + 20, 'the txId query and the 20-page cap');
});

test('F5: Binance history with a row whose txId is not a string is incomplete', async () => {
  for (const txId of [undefined, '7', 'null']) {
    const { client } = await wiredClient('binance', { [BINANCE_HISTORY]: `[${binanceRow({ txId })}]` });
    const got = await outcome(createVenue('binance', client).findDeposit(NETWORKS.bsc, HASH));
    assert.equal(got.error?.code, 'HISTORY_INCOMPLETE', `txId ${txId}: ${JSON.stringify(got)}`);
  }
});

test('F5 control: completed searches without a match are "no deposit" (null) on both exchanges', async () => {
  let pages = 0;
  const bybit = await wiredClient('bybit', {
    [BYBIT_RECORDS]: (url) => {
      if (url.searchParams.get('txID')) return bybitPage([]);
      pages += 1;
      return pages < 3
        ? bybitPage([bybitRow({ txID: `"${OTHER}"` })], String(pages))
        : bybitPage([bybitRow({ txID: '"Internal transfer"' })]);
    },
  });
  assert.equal(await createVenue('bybit', bybit.client).findDeposit(NETWORKS.bsc, HASH), null);
  const binance = await wiredClient('binance', {
    [BINANCE_HISTORY]: `[${binanceRow({ txId: `"${OTHER}"` })}]`,
  });
  assert.equal(await createVenue('binance', binance.client).findDeposit(NETWORKS.bsc, HASH), null);
});
