// Round 13 (live check), item 1: integer-documented exchange codes sent as strings of digits.
//
// Live observation (criterion 7, Bybit BSC, 2 USDT, credited on Bybit): Bybit V5 answered the
// deposit record's `travelRuleStatus` as a JSON string ("0"), not the documented JSON integer, and
// 3bd2a95 failed the read (BAD_RESPONSE), so topup_status said `unknown`. Bybit V5 sends many
// documented integers as strings. Every integer-documented code fundkit decides on (Bybit retCode,
// deposit record status and travelRuleStatus; Binance deposit history status and travelRuleStatus,
// deposit address isDefault) now reads a JSON integer or a JSON string of decimal digits, parsed.
// Anything else (a non-numeric string, a signed or fractional string, a float, a boolean, an
// object) still fails the read. Amounts keep their exact-decimal handling.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { ccxtClient, createVenue } from '../src/venues/index.mjs';
import { binanceDeposit, bybitDeposit, fakeBinanceClient, fakeBybitClient } from './fakes.mjs';

const HASH = '0x2e072b724d83535fe1153c28a9c3dd3c21178f6f85fde12568afa7c9eb75d3c1';
const OTHER = `0x${'cd'.repeat(20)}`;
const BIG = '12345678901234567890';
const BYBIT_RECORDS = '/v5/asset/deposit/query-record';
const BINANCE_HISTORY = '/sapi/v1/capital/deposit/hisrec';
const BINANCE_ADDRESS_LIST = '/sapi/v1/capital/deposit/address/list';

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

async function outcome(promise) {
  try {
    return { value: await promise };
  } catch (error) {
    return { error };
  }
}

const fieldsText = (row) =>
  Object.entries(row)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `"${key}":${value}`)
    .join(',');

/**
 * A Bybit V5 deposit record as Bybit sends it live: `travelRuleStatus`, `confirmations`,
 * `depositType`, `batchReleaseLimit` and `taxDepositRecordsId` as strings of digits; `fields` are
 * raw JSON texts by key.
 */
function bybitLiveRow(fields = {}) {
  return `{${fieldsText({
    coin: '"USDT"',
    chain: '"BSC"',
    amount: '"2"',
    txID: `"${HASH}"`,
    status: '3',
    toAddress: `"${OTHER}"`,
    tag: '""',
    depositFee: '""',
    successAt: '"1796160000000"',
    confirmations: '"15"',
    txIndex: '"88"',
    blockHash: `"0x${'ef'.repeat(32)}"`,
    batchReleaseLimit: '"-1"',
    depositType: '"0"',
    fromAddress: `"${OTHER}"`,
    taxDepositRecordsId: '"0"',
    taxStatus: '0',
    id: '"123456789"',
    travelRuleStatus: '"0"',
    ...fields,
  })}}`;
}

const bybitPage = (row, { bigId = false, retCode = '0' } = {}) =>
  `{"retCode":${retCode},"retMsg":"OK","result":{"rows":[${row}],"nextPageCursor":""}${
    bigId ? `,"id":${BIG}` : ''
  },"retExtInfo":{},"time":1796160000000}`;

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

const binancePage = (row, { bigId = false } = {}) =>
  `[${row}${bigId ? `,{"id":${BIG},"coin":"BTC","txId":"x","status":0}` : ''}]`;

// --- Bybit ------------------------------------------------------------------------------------

test('round 13: the live Bybit deposit record (travelRuleStatus "0", the other codes as strings) is credited for its hash', async () => {
  const wrong = [];
  for (const bigId of [true, false]) {
    for (const [name, fields] of Object.entries({
      'status 3, travelRuleStatus "0"': {},
      'status "3", travelRuleStatus "0"': { status: '"3"' },
      'status "10012", travelRuleStatus "0"': { status: '"10012"' },
      'status "3", no travelRuleStatus': { status: '"3"', travelRuleStatus: undefined },
    })) {
      const client = await wiredClient('bybit', {
        [BYBIT_RECORDS]: bybitPage(bybitLiveRow(fields), { bigId }),
      });
      const got = await outcome(createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH));
      const label = `${name}${bigId ? ' (re-quoted response)' : ''}`;
      if (got.value?.status !== 'credited' || got.value?.amount !== '2') {
        wrong.push(
          `${label}: ${got.error ? `${got.error.code} ${got.error.message}` : JSON.stringify(got.value)}`,
        );
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test('round 13: Bybit codes sent as strings of digits keep their meaning (holds, failures, pending)', async () => {
  const wrong = [];
  for (const bigId of [true, false]) {
    for (const [name, { fields, status, text }] of Object.entries({
      'travelRuleStatus "1"': {
        fields: { travelRuleStatus: '"1"' },
        status: 'held',
        text: /travelRuleStatus 1/,
      },
      'travelRuleStatus "2"': { fields: { travelRuleStatus: '"2"' }, status: 'held', text: /Pending/ },
      'travelRuleStatus "3"': { fields: { travelRuleStatus: '"3"' }, status: 'held', text: /Rejected/ },
      'travelRuleStatus "00" (leading zero)': { fields: { travelRuleStatus: '"00"' }, status: 'credited' },
      'status "4"': { fields: { status: '"4"' }, status: 'failed' },
      'status "2"': { fields: { status: '"2"' }, status: 'pending' },
      'status "03" (leading zero)': { fields: { status: '"03"' }, status: 'credited' },
      'depositType "20"': { fields: { depositType: '"20"' }, status: 'held', text: /AML/ },
    })) {
      const client = await wiredClient('bybit', {
        [BYBIT_RECORDS]: bybitPage(bybitLiveRow(fields), { bigId }),
      });
      const got = await outcome(createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH));
      const label = `${name}${bigId ? ' (re-quoted response)' : ''}`;
      if (got.value?.status !== status || (text && !text.test(got.value.exchangeStatus.text))) {
        wrong.push(
          `${label}: ${got.error ? `${got.error.code} ${got.error.message}` : JSON.stringify(got.value)}`,
        );
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test('round 13: a Bybit code that is neither a JSON integer nor a string of digits still fails the read (BAD_RESPONSE)', async () => {
  const wrong = [];
  for (const bigId of [true, false]) {
    for (const [name, fields] of Object.entries({
      'travelRuleStatus "abc"': { travelRuleStatus: '"abc"' },
      'status "abc"': { status: '"abc"' },
      'travelRuleStatus ""': { travelRuleStatus: '""' },
      'travelRuleStatus " 0"': { travelRuleStatus: '" 0"' },
      'travelRuleStatus "-1"': { travelRuleStatus: '"-1"' },
      'travelRuleStatus "0.0"': { travelRuleStatus: '"0.0"' },
      'travelRuleStatus "1e0"': { travelRuleStatus: '"1e0"' },
      'status "3.5"': { status: '"3.5"' },
      'status "99999999999999999999" (above 2^53)': { status: '"99999999999999999999"' },
      'status 3.5': { status: '3.5' },
      'status true': { status: 'true' },
      'travelRuleStatus {}': { travelRuleStatus: '{}' },
      'travelRuleStatus null': { travelRuleStatus: 'null' },
    })) {
      const client = await wiredClient('bybit', {
        [BYBIT_RECORDS]: bybitPage(bybitLiveRow(fields), { bigId }),
      });
      const got = await outcome(createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH));
      const label = `${name}${bigId ? ' (re-quoted response)' : ''}`;
      const key = Object.keys(fields)[0];
      if (got.error?.code !== 'BAD_RESPONSE' || !got.error.message.includes(key)) {
        wrong.push(
          `${label}: ${got.error ? `${got.error.code} ${got.error.message}` : JSON.stringify(got.value)}`,
        );
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test('round 13: Bybit retCode "0" (a string of digits) reads; "abc", "0.0" and "-0" do not', async () => {
  const wrong = [];
  for (const bigId of [true, false]) {
    for (const [retCode, ok] of [
      ['"0"', true],
      ['"abc"', false],
      ['"0.0"', false],
      ['"-0"', false],
      ['"10001"', false],
    ]) {
      const client = await wiredClient('bybit', {
        [BYBIT_RECORDS]: bybitPage(bybitLiveRow(), { bigId, retCode }),
      });
      const got = await outcome(createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH));
      const label = `retCode ${retCode}${bigId ? ' (re-quoted response)' : ''}`;
      // A failure is a read failure: fundkit's BAD_RESPONSE, or ccxt's own error check, which
      // fails every retCode but "0" before fundkit reads it ("00" included).
      if (ok ? got.value?.status !== 'credited' : !got.error) {
        wrong.push(
          `${label}: ${got.error ? `${got.error.code} ${got.error.message}` : JSON.stringify(got.value)}`,
        );
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test('round 13: fake Bybit client: travelRuleStatus "0" with status "3" is credited; "abc" fails the read', async () => {
  const credited = fakeBybitClient({
    deposits: [bybitDeposit({ txID: HASH, status: '3', travelRuleStatus: '0', depositType: '0' })],
  });
  assert.equal((await createVenue('bybit', credited).findDeposit(NETWORKS.bsc, HASH)).status, 'credited');
  const held = fakeBybitClient({
    deposits: [bybitDeposit({ txID: HASH, status: 3, travelRuleStatus: '1' })],
  });
  assert.equal((await createVenue('bybit', held).findDeposit(NETWORKS.bsc, HASH)).status, 'held');
  for (const fields of [{ travelRuleStatus: 'abc' }, { status: 'abc' }, { status: 3.5 }, { status: false }]) {
    const client = fakeBybitClient({ deposits: [bybitDeposit({ txID: HASH, status: 3, ...fields })] });
    await assert.rejects(
      createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH),
      (error) => error.code === 'BAD_RESPONSE' && error.hold === true,
      JSON.stringify(fields),
    );
  }
});

// --- Binance ----------------------------------------------------------------------------------

test('round 13: Binance deposit history status and travelRuleStatus as strings of digits keep their meaning; "abc" fails the read', async () => {
  const wrong = [];
  for (const bigId of [true, false]) {
    for (const [name, { fields, status }] of Object.entries({
      'status "1", travelRuleStatus "0"': {
        fields: { status: '"1"', travelRuleStatus: '"0"' },
        status: 'credited',
      },
      'status "6"': { fields: { status: '"6"' }, status: 'credited' },
      'status "0"': { fields: { status: '"0"' }, status: 'pending' },
      'status "2"': { fields: { status: '"2"' }, status: 'failed' },
      'status "8"': { fields: { status: '"8"' }, status: 'held' },
      'travelRuleStatus "1"': { fields: { travelRuleStatus: '"1"' }, status: 'held' },
      'status "abc"': { fields: { status: '"abc"' }, code: 'BAD_RESPONSE' },
      'travelRuleStatus "abc"': { fields: { travelRuleStatus: '"abc"' }, code: 'BAD_RESPONSE' },
      'status "1.0"': { fields: { status: '"1.0"' }, code: 'BAD_RESPONSE' },
      'status "-1"': { fields: { status: '"-1"' }, code: 'BAD_RESPONSE' },
    })) {
      const client = await wiredClient('binance', {
        [BINANCE_HISTORY]: binancePage(binanceRow(fields), { bigId }),
      });
      const got = await outcome(createVenue('binance', client).findDeposit(NETWORKS.bsc, HASH));
      const label = `${name}${bigId ? ' (re-quoted response)' : ''}`;
      const right = status ? got.value?.status === status : got.error?.code === 'BAD_RESPONSE';
      if (!right) {
        wrong.push(
          `${label}: ${got.error ? `${got.error.code} ${got.error.message}` : JSON.stringify(got.value)}`,
        );
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test('round 13: Binance address list isDefault "1" marks the default address; "abc" or "1.0" marks none', async () => {
  const ADDRESS = `0x${'12'.repeat(20)}`;
  for (const [isDefault, ok] of [
    ['1', true],
    ['"1"', true],
    ['"0"', false],
    ['"abc"', false],
    ['"1.0"', false],
    ['true', false],
  ]) {
    const client = await wiredClient('binance', {
      [BINANCE_ADDRESS_LIST]: `[{"coin":"ETH","address":"${ADDRESS}","tag":"","isDefault":${isDefault}}]`,
    });
    client.fetchDepositAddress = async () => ({
      currency: 'USDT',
      network: NETWORKS.bsc.ccxtCode,
      address: ADDRESS,
      info: { address: ADDRESS, tag: '' },
    });
    const got = await outcome(createVenue('binance', client).depositAddress(NETWORKS.bsc));
    if (ok) {
      assert.equal(
        got.value?.address?.toLowerCase(),
        ADDRESS,
        `isDefault ${isDefault}: ${got.error?.message}`,
      );
    } else {
      assert.equal(got.error?.code, 'NETWORK_NOT_LISTED', `isDefault ${isDefault}: ${JSON.stringify(got)}`);
    }
  }
});

test('round 13: fake Binance client: status "1" with travelRuleStatus "0" is credited; "abc" fails the read', async () => {
  const client = fakeBinanceClient({
    deposits: [binanceDeposit({ txId: HASH, status: '1', travelRuleStatus: '0' })],
  });
  assert.equal((await createVenue('binance', client).findDeposit(NETWORKS.bsc, HASH)).status, 'credited');
  for (const fields of [{ status: 'abc' }, { travelRuleStatus: 'abc' }, { status: 1.5 }]) {
    const bad = fakeBinanceClient({ deposits: [binanceDeposit({ txId: HASH, status: 1, ...fields })] });
    await assert.rejects(
      createVenue('binance', bad).findDeposit(NETWORKS.bsc, HASH),
      (error) => error.code === 'BAD_RESPONSE' && error.hold === true,
      JSON.stringify(fields),
    );
  }
});
