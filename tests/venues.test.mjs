import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { createVenue } from '../src/venues/index.mjs';
import { chooseNetwork } from '../src/venues/choose.mjs';
import {
  binanceDeposit,
  bybitDeposit,
  DEPOSIT_ADDRESS,
  fakeBinanceClient,
  fakeBybitClient,
} from './fakes.mjs';

const HASH = `0x${'ab'.repeat(32)}`;

async function holdCode(promise) {
  try {
    await promise;
  } catch (error) {
    assert.equal(error.hold, true, `not a hold: ${error.message}`);
    assert.ok(error.message.length > 0);
    return error.code;
  }
  return 'NO_HOLD';
}

const FACTORIES = {
  binance: { fake: fakeBinanceClient, enable: 'depositEnable', on: true, off: false },
  bybit: { fake: fakeBybitClient, enable: 'chainDeposit', on: '1', off: '0' },
};

for (const [exchange, f] of Object.entries(FACTORIES)) {
  const networks = (bsc, arbitrum) => ({
    [exchange === 'binance' ? 'networks' : 'chains']: {
      bsc: { [f.enable]: bsc ? f.on : f.off },
      arbitrum: { [f.enable]: arbitrum ? f.on : f.off },
    },
  });

  test(`${exchange}: network status parsing, enabled and disabled per network`, async () => {
    const venue = createVenue(exchange, f.fake(networks(true, false)));
    const bsc = await venue.networkStatus(NETWORKS.bsc);
    const arb = await venue.networkStatus(NETWORKS.arbitrum);
    assert.equal(bsc.enabled, true);
    assert.equal(arb.enabled, false);
    assert.match(arb.reason, /disabled|suspended/);
  });

  test(`${exchange}: key check`, async () => {
    const good = createVenue(exchange, f.fake());
    await good.keyCheck();
    const bad =
      exchange === 'binance'
        ? f.fake({ restrictions: { enableReading: false } })
        : f.fake({ apiInfo: { isMaster: false, readOnly: 1 } });
    assert.equal(
      await holdCode(createVenue(exchange, bad).keyCheck()),
      exchange === 'binance' ? 'KEY_CANNOT_READ' : 'KEY_NOT_MAIN_ACCOUNT',
    );
  });

  test(`${exchange}: contract mismatch holds`, async () => {
    const wrong = { [f.enable]: f.on, contractAddress: '0x1111111111111111111111111111111111111111' };
    const client = f.fake(exchange === 'binance' ? { networks: { bsc: wrong } } : { chains: { bsc: wrong } });
    assert.equal(
      await holdCode(createVenue(exchange, client).networkStatus(NETWORKS.bsc)),
      'CONTRACT_MISMATCH',
    );
  });

  test(`${exchange}: memo required holds`, async () => {
    const client =
      exchange === 'binance'
        ? f.fake({ networks: { bsc: { withdrawTag: true } } })
        : f.fake({ tag: '123456' });
    const venue = createVenue(exchange, client);
    const code =
      exchange === 'binance'
        ? await holdCode(venue.networkStatus(NETWORKS.bsc))
        : await holdCode(venue.depositAddress(NETWORKS.bsc));
    assert.equal(code, 'MEMO_REQUIRED');
    // A tag on the Binance address row also holds.
    if (exchange === 'binance') {
      assert.equal(
        await holdCode(createVenue(exchange, f.fake({ tag: '777' })).depositAddress(NETWORKS.bsc)),
        'MEMO_REQUIRED',
      );
    }
  });

  test(`${exchange}: deposit address, with its source and read time`, async () => {
    const venue = createVenue(exchange, f.fake());
    for (const network of [NETWORKS.bsc, NETWORKS.arbitrum]) {
      const read = await venue.depositAddress(network);
      assert.equal(read.address, DEPOSIT_ADDRESS);
      assert.equal(read.memo, null);
      assert.match(read.source, exchange === 'binance' ? /Binance/ : /Bybit/);
      assert.match(read.readAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
    }
  });

  test(`${exchange}: address cross-check mismatch holds`, async () => {
    const other = '0x00000000000000000000000000000000000000Bb';
    const client =
      exchange === 'binance' ? f.fake({ addressListAddress: other }) : f.fake({ rawAddress: other });
    assert.equal(
      await holdCode(createVenue(exchange, client).depositAddress(NETWORKS.bsc)),
      'READS_DISAGREE',
    );
    const invalid = f.fake({ address: '0x1234' });
    assert.equal(
      await holdCode(createVenue(exchange, invalid).depositAddress(NETWORKS.bsc)),
      'ADDRESS_INVALID',
    );
  });

  test(`${exchange}: a deposit minimum the exchange publishes, or unknown`, async () => {
    const published =
      exchange === 'binance'
        ? f.fake({ networks: { bsc: { depositMin: '0.5' } } })
        : f.fake({ chains: { bsc: { chainDeposit: '1', depositMin: '0.5' } } });
    const known = await createVenue(exchange, published).networkStatus(NETWORKS.bsc);
    assert.deepEqual(known.minimum, { known: true, value: '0.5', field: known.minimum.field });
    assert.match(known.minimum.field, /depositMin/);

    const absent =
      exchange === 'binance'
        ? f.fake()
        : f.fake({ chains: { bsc: { chainDeposit: '1', depositMin: undefined } } });
    const unknown = await createVenue(exchange, absent).networkStatus(NETWORKS.bsc);
    assert.equal(unknown.minimum.known, false);
    assert.equal(unknown.minimum.value, null);

    const garbage =
      exchange === 'binance'
        ? f.fake({ networks: { bsc: { depositMin: 'n/a' } } })
        : f.fake({ chains: { bsc: { chainDeposit: '1', depositMin: '-1' } } });
    assert.equal(
      await holdCode(createVenue(exchange, garbage).networkStatus(NETWORKS.bsc)),
      'DEPOSIT_MINIMUM_UNREADABLE',
    );
  });
}

// Repair round 2, B1: the address-list row's `coin` is the network address space ("ETH for all
// EVM-like network"), as a live read-only response of 2026-12-01 showed for BSC and Arbitrum.
test('binance: the address row with coin "ETH" (live shape of 2026-12-01) is accepted on BSC and Arbitrum', async () => {
  const client = fakeBinanceClient();
  const venue = createVenue('binance', client);
  for (const network of [NETWORKS.bsc, NETWORKS.arbitrum]) {
    const read = await venue.depositAddress(network);
    assert.equal(read.address, DEPOSIT_ADDRESS);
    assert.equal(read.memo, null);
  }
  const listed = client.calls.filter(([name]) => name === 'sapiGetCapitalDepositAddressList');
  assert.deepEqual(
    listed.map(([, params]) => params),
    [
      { coin: 'USDT', network: 'BSC' },
      { coin: 'USDT', network: 'ARBITRUM' },
    ],
  );
});

for (const coin of ['BTC', 'USDT', 'BNB', 'TRX', '', undefined, null]) {
  test(`binance: an address row with coin ${JSON.stringify(coin)} holds (only the address space ETH is accepted)`, async () => {
    const client = fakeBinanceClient({
      addressRows: [{ coin, address: DEPOSIT_ADDRESS, tag: '', isDefault: 1 }],
    });
    for (const network of [NETWORKS.bsc, NETWORKS.arbitrum]) {
      assert.equal(await holdCode(createVenue('binance', client).depositAddress(network)), 'WRONG_COIN');
    }
  });
}

test('binance: a non-empty tag on the ETH address row holds', async () => {
  for (const tag of ['777', 'memo']) {
    const client = fakeBinanceClient({
      addressRows: [{ coin: 'ETH', address: DEPOSIT_ADDRESS, tag, isDefault: 1 }],
    });
    assert.equal(
      await holdCode(createVenue('binance', client).depositAddress(NETWORKS.bsc)),
      'MEMO_REQUIRED',
    );
  }
});

test('binance: of several address rows the isDefault 1 row is used; it must match fetchDepositAddress', async () => {
  const other = '0x00000000000000000000000000000000000000Aa';
  const rows = (defaultAddress) => [
    { coin: 'ETH', address: other, tag: '', isDefault: 0 },
    { coin: 'ETH', address: defaultAddress, tag: '', isDefault: 1 },
  ];
  const good = fakeBinanceClient({ addressRows: rows(DEPOSIT_ADDRESS) });
  assert.equal(
    (await createVenue('binance', good).depositAddress(NETWORKS.arbitrum)).address,
    DEPOSIT_ADDRESS,
  );
  const mismatch = fakeBinanceClient({ addressRows: rows(other) });
  assert.equal(
    await holdCode(createVenue('binance', mismatch).depositAddress(NETWORKS.arbitrum)),
    'READS_DISAGREE',
  );
  const noDefault = fakeBinanceClient({
    addressRows: [{ coin: 'ETH', address: DEPOSIT_ADDRESS, tag: '', isDefault: 0 }],
  });
  assert.equal(
    await holdCode(createVenue('binance', noDefault).depositAddress(NETWORKS.bsc)),
    'NETWORK_NOT_LISTED',
  );
});

// Repair round 2, N5: Binance marks `sameAddress` "Obsoleted, recomment to use withdrawTag";
// `withdrawTag` is "If the coin needs to provide memo to withdraw"
// (https://developers.binance.com/docs/wallet/capital, All Coins' Information).
test('binance: the memo flag is withdrawTag, not the obsolete sameAddress', async () => {
  const flagged = fakeBinanceClient({ networks: { bsc: { withdrawTag: true, sameAddress: false } } });
  assert.equal(await holdCode(createVenue('binance', flagged).networkStatus(NETWORKS.bsc)), 'MEMO_REQUIRED');
  const obsolete = fakeBinanceClient({ networks: { bsc: { withdrawTag: false, sameAddress: true } } });
  assert.equal((await createVenue('binance', obsolete).networkStatus(NETWORKS.bsc)).enabled, true);
});

for (const bad of [undefined, null, 'false', 0, 1, 'true']) {
  test(`binance: an unreadable withdrawTag (${JSON.stringify(bad)}) holds`, async () => {
    const networks = { bsc: { withdrawTag: bad }, arbitrum: { depositEnable: true } };
    const client = fakeBinanceClient({ networks });
    assert.equal(
      await holdCode(createVenue('binance', client).networkStatus(NETWORKS.bsc)),
      'MEMO_FLAG_UNREADABLE',
    );
  });
}

test('binance: withdrawTag false and a non-empty address-row tag still holds', async () => {
  const client = fakeBinanceClient({ networks: { bsc: { withdrawTag: false } }, tag: '42' });
  const venue = createVenue('binance', client);
  assert.equal((await venue.networkStatus(NETWORKS.bsc)).enabled, true);
  assert.equal(await holdCode(venue.depositAddress(NETWORKS.bsc)), 'MEMO_REQUIRED');
});

test('binance: depositDust is never taken as the minimum', async () => {
  const status = await createVenue('binance', fakeBinanceClient()).networkStatus(NETWORKS.bsc);
  assert.equal(status.minimum.known, false);
});

// Review finding 5: the legacy depositDust rule (fundkit-legacy lib/venues/index.mjs:189-207).
test('binance: a readable depositDust is reported as the dust threshold, not the minimum', async () => {
  const status = await createVenue('binance', fakeBinanceClient()).networkStatus(NETWORKS.bsc);
  assert.deepEqual(status.dust, { value: '0.01', field: 'Binance networkList depositDust' });
  // Review round 4, I5: a JSON number is no longer converted (see the tests at the end of this file).
  const absent = fakeBinanceClient({ networks: { bsc: { depositDust: undefined } } });
  assert.equal((await createVenue('binance', absent).networkStatus(NETWORKS.bsc)).dust, null);
});

for (const bad of ['n/a', '', '-1', '1e-3', true]) {
  test(`binance: an unreadable depositDust (${JSON.stringify(bad)}) holds`, async () => {
    const client = fakeBinanceClient({ networks: { bsc: { depositDust: bad } } });
    assert.equal(
      await holdCode(createVenue('binance', client).networkStatus(NETWORKS.bsc)),
      'DEPOSIT_DUST_UNREADABLE',
    );
  });
}

test('binance: with a published depositMin, depositDust is not consulted (legacy rule)', async () => {
  const client = fakeBinanceClient({ networks: { bsc: { depositMin: '1', depositDust: 'n/a' } } });
  const status = await createVenue('binance', client).networkStatus(NETWORKS.bsc);
  assert.equal(status.minimum.value, '1');
  assert.equal(status.dust, null);
});

test('bybit: no dust threshold', async () => {
  assert.equal((await createVenue('bybit', fakeBybitClient()).networkStatus(NETWORKS.bsc)).dust, null);
});

const BINANCE_STATUSES = [
  [0, 'pending'],
  [1, 'credited'],
  [6, 'credited'],
  [2, 'failed'],
  [7, 'held'],
  [8, 'held'],
  [99, 'pending'],
];

for (const [raw, expected] of BINANCE_STATUSES) {
  test(`binance: deposit status ${raw} -> ${expected}`, async () => {
    const client = fakeBinanceClient({
      deposits: [
        binanceDeposit({ txId: `0x${'cd'.repeat(32)}` }),
        binanceDeposit({ txId: HASH.toUpperCase().replace('0X', '0x'), status: raw, amount: '2' }),
      ],
    });
    const found = await createVenue('binance', client).findDeposit(NETWORKS.bsc, HASH);
    assert.equal(found.status, expected);
    assert.equal(found.amount, '2');
    assert.equal(found.exchangeStatus.raw, raw);
    assert.equal(typeof found.exchangeStatus.text, 'string');
    if (raw === 99) assert.match(found.exchangeStatus.text, /undocumented/);
  });
}

test('binance: travel rule information required -> held', async () => {
  const client = fakeBinanceClient({
    deposits: [binanceDeposit({ txId: HASH, status: 0, travelRuleStatus: 1 })],
  });
  const found = await createVenue('binance', client).findDeposit(NETWORKS.bsc, HASH);
  assert.equal(found.status, 'held');
});

const BYBIT_STATUSES = [
  [0, 'pending'],
  [1, 'pending'],
  [2, 'pending'],
  [3, 'credited'],
  [4, 'failed'],
  [7, 'pending'],
  [10011, 'pending'],
  [10012, 'credited'],
  [70011, 'failed'],
  [70012, 'credited'],
  [70013, 'pending'],
  [12345, 'pending'],
];

for (const [raw, expected] of BYBIT_STATUSES) {
  test(`bybit: deposit status ${raw} -> ${expected}`, async () => {
    const client = fakeBybitClient({ deposits: [bybitDeposit({ txID: HASH, status: raw, amount: '2' })] });
    const found = await createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH);
    assert.equal(found.status, expected);
    assert.equal(found.amount, '2');
    assert.equal(found.exchangeStatus.raw, raw);
  });
}

// Review finding 6: compliance holds are held whatever the processing status says. Repair round 6
// (E4): only in their documented JSON types (depositType a string, travelRuleStatus an integer);
// the other types fail the read (see the BAD_RESPONSE test below).
const BYBIT_HOLDS = [
  [{ depositType: '20', status: 2 }, /AML/],
  [{ depositType: '20', status: 3 }, /AML/],
  [{ depositType: '50', status: 1 }, /blocked/],
  [{ travelRuleStatus: 1, status: 2 }, /counterparty/i],
  [{ travelRuleStatus: 1, status: 3 }, /counterparty/i],
];

for (const [fields, text] of BYBIT_HOLDS) {
  test(`bybit: compliance hold ${JSON.stringify(fields)} -> held`, async () => {
    const client = fakeBybitClient({ deposits: [bybitDeposit({ txID: HASH, ...fields })] });
    const found = await createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH);
    assert.equal(found.status, 'held');
    assert.match(found.exchangeStatus.text, text);
  });
}

// Repair round 2, N4: depositType 10 (daily deposit limit) and travelRuleStatus 2 (Pending) / 3
// (Rejected) are held too, with Bybit's own text
// (https://bybit-exchange.github.io/docs/v5/asset/deposit/deposit-record).
const BYBIT_MORE_HOLDS = [
  [{ depositType: '10', status: 2 }, /depositType 10.*the deposit reaches daily deposit limit/],
  [{ depositType: '10', status: 3 }, /depositType 10.*the deposit reaches daily deposit limit/],
  [{ travelRuleStatus: 2, status: 2 }, /travelRuleStatus 2.*Pending.*under review/],
  [{ travelRuleStatus: 2, status: 3 }, /travelRuleStatus 2.*Pending.*under review/],
  [{ travelRuleStatus: 3, status: 2 }, /travelRuleStatus 3.*Rejected.*rejected or failed/],
  [{ travelRuleStatus: 3, status: 3 }, /travelRuleStatus 3.*Rejected.*rejected or failed/],
];

for (const [fields, text] of BYBIT_MORE_HOLDS) {
  test(`bybit: ${JSON.stringify(fields)} -> held with Bybit's text`, async () => {
    const client = fakeBybitClient({ deposits: [bybitDeposit({ txID: HASH, ...fields })] });
    const found = await createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH);
    assert.equal(found.status, 'held');
    assert.match(found.exchangeStatus.text, text);
  });
}

test('bybit: depositType 0 and travelRuleStatus 0 keep the status mapping', async () => {
  for (const fields of [
    { depositType: '0', travelRuleStatus: 0, status: 3, expected: 'credited' },
    { depositType: '0', travelRuleStatus: 0, status: 2, expected: 'pending' },
    { depositType: '0', status: 4, expected: 'failed' },
  ]) {
    const { expected, ...row } = fields;
    const client = fakeBybitClient({ deposits: [bybitDeposit({ txID: HASH, ...row })] });
    assert.equal((await createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH)).status, expected);
  }
});

// Repair round 6 (E4): a code in another JSON type than documented fails the read (BAD_RESPONSE),
// whether it would hold or not: depositType as a number. Round 13 (live check): an integer code
// (travelRuleStatus, status) sent as a string of digits reads, as Bybit V5 sends it; a
// non-numeric, signed or fractional string still fails the read.
test('bybit: a deposit record code of the wrong JSON type fails the read (BAD_RESPONSE)', async () => {
  for (const fields of [
    { depositType: 20, status: 3 },
    { depositType: 10, status: 3 },
    { depositType: 0, status: 3 },
    { travelRuleStatus: 'abc', status: 2 },
    { travelRuleStatus: '-1', status: 3 },
    { status: '3.0' },
  ]) {
    const client = fakeBybitClient({ deposits: [bybitDeposit({ txID: HASH, ...fields })] });
    await assert.rejects(
      createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH),
      (error) => error.code === 'BAD_RESPONSE' && error.hold === true,
      JSON.stringify(fields),
    );
  }
});

test('bybit: integer codes sent as strings of digits keep their meaning (round 13)', async () => {
  for (const [fields, expected] of [
    [{ travelRuleStatus: '1', status: 2 }, 'held'],
    [{ travelRuleStatus: '0', status: 3 }, 'credited'],
    [{ status: '3' }, 'credited'],
  ]) {
    const client = fakeBybitClient({ deposits: [bybitDeposit({ txID: HASH, ...fields })] });
    const found = await createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH);
    assert.equal(found.status, expected, JSON.stringify(fields));
  }
});

test('bybit: retCode "abc" fails the read (BAD_RESPONSE); "0" reads (round 13)', async () => {
  for (const [retCode, ok] of [
    ['0', true],
    ['abc', false],
    ['0.0', false],
    [false, false],
  ]) {
    const client = fakeBybitClient({ deposits: [bybitDeposit({ txID: HASH, status: 3 })] });
    const call = client.privateGetV5AssetDepositQueryRecord.bind(client);
    client.privateGetV5AssetDepositQueryRecord = async (params) => ({ ...(await call(params)), retCode });
    const read = createVenue('bybit', client).findDeposit(NETWORKS.bsc, HASH);
    if (ok) assert.equal((await read).status, 'credited');
    else {
      await assert.rejects(
        read,
        (error) => error.code === 'BAD_RESPONSE' && /retCode/.test(error.message),
        String(retCode),
      );
    }
  }
});

for (const status of [0, 1, 6, 2]) {
  test(`binance: travelRuleStatus 1 with status ${status} -> held`, async () => {
    const client = fakeBinanceClient({
      deposits: [binanceDeposit({ txId: HASH, status, travelRuleStatus: 1 })],
    });
    const found = await createVenue('binance', client).findDeposit(NETWORKS.bsc, HASH);
    assert.equal(found.status, 'held');
    assert.match(found.exchangeStatus.text, /travel rule required to provide deposit info/);
  });
}

for (const exchange of ['binance', 'bybit']) {
  test(`${exchange}: no deposit with that hash -> null`, async () => {
    const venue = createVenue(exchange, FACTORIES[exchange].fake());
    assert.equal(await venue.findDeposit(NETWORKS.bsc, HASH), null);
  });
}

// Review finding 7: the lookup uses the hash filter and a window from the plan's creation time,
// and pages through the history when the filter finds nothing.
const DAY = 24 * 60 * 60_000;
const LOOKUP = {
  binance: {
    fake: fakeBinanceClient,
    row: (txId, time) => binanceDeposit({ txId, insertTime: time, status: 1 }),
    method: 'sapiGetCapitalDepositHisrec',
    hashParam: 'txId',
    defaultWindowDays: 90,
    pageSize: 1000,
  },
  bybit: {
    fake: fakeBybitClient,
    row: (txID, time) => bybitDeposit({ txID, successAt: time, status: 3 }),
    method: 'privateGetV5AssetDepositQueryRecord',
    hashParam: 'txID',
    defaultWindowDays: 30,
    pageSize: 50,
  },
};

for (const [exchange, l] of Object.entries(LOOKUP)) {
  test(`${exchange}: deposit lookup finds a record beyond the first page (hash stored without 0x)`, async () => {
    const now = Date.now();
    const since = now - 2 * 60 * 60_000;
    const others = Array.from({ length: l.pageSize * 2 + 7 }, (_, i) =>
      l.row(`0x${i.toString(16).padStart(64, '0')}`, now - i * 1000),
    );
    // The exchange lists our deposit without 0x, older than every other row (last page).
    const client = l.fake({ deposits: [...others, l.row(HASH.slice(2), since + 60_000)] });
    const found = await createVenue(exchange, client).findDeposit(NETWORKS.bsc, HASH, { since });
    assert.ok(found, 'the record on the last page is found');
    assert.equal(found.status, 'credited');
    const calls = client.calls.filter(([name]) => name === l.method).map(([, params]) => params);
    assert.equal(calls[0][l.hashParam], HASH, 'the first query filters by the transaction hash');
    for (const params of calls) assert.equal(params.startTime, since);
    assert.ok(calls.length >= 3, `paged: ${calls.length} queries`);
  });

  test(`${exchange}: deposit lookup finds a record older than the default window`, async () => {
    const now = Date.now();
    const since = now - (l.defaultWindowDays + 10) * DAY;
    const client = l.fake({ deposits: [l.row(HASH, since + 10 * 60_000)] });
    const venue = createVenue(exchange, client);
    const found = await venue.findDeposit(NETWORKS.bsc, HASH, { since });
    assert.ok(found, 'found with startTime from the plan');
    assert.equal(found.status, 'credited');
    const [params] = client.calls.filter(([name]) => name === l.method).map(([, p]) => p);
    assert.equal(params[l.hashParam], HASH);
    assert.equal(params.startTime, since);
    assert.ok(params.endTime - params.startTime < l.defaultWindowDays * DAY, 'within the API maximum window');
  });
}

// Criterion 5: network choice.
for (const exchange of ['binance', 'bybit']) {
  const f = FACTORIES[exchange];
  const make = (bsc, arbitrum) =>
    createVenue(
      exchange,
      f.fake({
        [exchange === 'binance' ? 'networks' : 'chains']: {
          bsc: { [f.enable]: bsc ? f.on : f.off },
          arbitrum: { [f.enable]: arbitrum ? f.on : f.off },
        },
      }),
    );

  test(`${exchange}: network choice — BSC enabled: BSC`, async () => {
    assert.equal((await chooseNetwork(make(true, true), null)).network.key, 'bsc');
    assert.equal((await chooseNetwork(make(true, false), null)).network.key, 'bsc');
  });

  test(`${exchange}: network choice — BSC disabled, Arbitrum enabled: Arbitrum`, async () => {
    assert.equal((await chooseNetwork(make(false, true), null)).network.key, 'arbitrum');
  });

  test(`${exchange}: network choice — both disabled: hold naming both`, async () => {
    let caught;
    try {
      await chooseNetwork(make(false, false), null);
    } catch (error) {
      caught = error;
    }
    assert.equal(caught?.code, 'NO_NETWORK_ENABLED');
    assert.match(caught.message, /BNB Smart Chain/);
    assert.match(caught.message, /Arbitrum One/);
  });

  test(`${exchange}: a named network is used, or held when disabled`, async () => {
    assert.equal((await chooseNetwork(make(true, true), 'arbitrum')).network.key, 'arbitrum');
    assert.equal(await holdCode(chooseNetwork(make(true, false), 'arbitrum')), 'DEPOSIT_DISABLED');
    assert.equal(await holdCode(chooseNetwork(make(true, true), 'tron')), 'NETWORK_UNSUPPORTED');
  });
}

test('ccxtClient builds pinned ccxt clients with every method the adapters call (no network)', async () => {
  const { ccxtClient } = await import('../src/venues/index.mjs');
  const methods = {
    binance: [
      'sapiGetAccountApiRestrictions',
      'sapiGetCapitalConfigGetall',
      'fetchDepositAddress',
      'sapiGetCapitalDepositAddressList',
      'sapiGetCapitalDepositHisrec',
    ],
    bybit: [
      'privateGetV5UserQueryApi',
      'privateGetV5AssetCoinQueryInfo',
      'fetchDepositAddressesByNetwork',
      'privateGetV5AssetDepositQueryAddress',
      'privateGetV5AssetDepositQueryRecord',
    ],
  };
  for (const [exchange, names] of Object.entries(methods)) {
    const client = await ccxtClient(exchange, { apiKey: 'k'.repeat(16), secret: 's'.repeat(16) });
    assert.equal(client.version === undefined || typeof client.version === 'string', true);
    for (const name of names) assert.equal(typeof client[name], 'function', `${exchange}.${name}`);
    assert.equal(client.options.networks.ARBITRUM, NETWORKS.arbitrum.ids[exchange]);
    assert.equal(client.options.networks.BEP20, NETWORKS.bsc.ids[exchange]);
  }
  // The installed package is the pinned one (read from its manifest: ccxt.version may lag the package).
  const fs = await import('node:fs');
  const manifest = new URL('../node_modules/ccxt/package.json', import.meta.url);
  assert.equal(JSON.parse(fs.readFileSync(manifest, 'utf8')).version, '4.5.95');
});

// Review finding 9: Binance markets load without the margin endpoints a read-only key may not call.
test('ccxtClient: binance loadMarkets calls no margin endpoint (fetchMargins: false, spot only)', async () => {
  const { ccxtClient } = await import('../src/venues/index.mjs');
  const client = await ccxtClient('binance', { apiKey: 'k'.repeat(16), secret: 's'.repeat(16) });
  const called = [];
  const stub = (name, answer) => {
    client[name] = async () => {
      called.push(name);
      return answer;
    };
  };
  // No request may reach the network.
  client.fetch = async (url) => {
    throw new Error(`unexpected network request ${url}`);
  };
  stub('publicGetExchangeInfo', { timezone: 'UTC', serverTime: Date.now(), symbols: [] });
  stub('sapiGetCapitalConfigGetall', []);
  stub('sapiGetMarginAllPairs', []);
  stub('sapiGetMarginIsolatedAllPairs', []);
  stub('fapiPublicGetExchangeInfo', { symbols: [] });
  stub('dapiPublicGetExchangeInfo', { symbols: [] });
  await client.loadMarkets();
  assert.equal(client.options.fetchMargins, false);
  assert.ok(called.includes('publicGetExchangeInfo'), called.join(','));
  assert.deepEqual(
    called.filter((name) => /Margin|fapi|dapi/.test(name)),
    [],
    'no margin or derivatives endpoint',
  );
});

// Review round 4, I5: exchange numbers are taken only from raw decimal strings. ccxt hands over the
// JSON.parse'd response: a decimal string arrives exactly as the exchange wrote it, but a JSON number
// has already been converted to a binary float (0.5000000000000000001 arrives as 0.5), so it holds
// rather than being converted back. On 8cc130c a numeric minimum or dust was taken via String().
const parsed = (text) => JSON.parse(text);
const AMOUNT_FIELDS = [
  { exchange: 'binance', field: 'depositMin', code: 'DEPOSIT_MINIMUM_UNREADABLE', read: (s) => s.minimum },
  { exchange: 'bybit', field: 'depositMin', code: 'DEPOSIT_MINIMUM_UNREADABLE', read: (s) => s.minimum },
  { exchange: 'binance', field: 'depositDust', code: 'DEPOSIT_DUST_UNREADABLE', read: (s) => s.dust },
];
for (const { exchange, field, code, read } of AMOUNT_FIELDS) {
  const venueWith = (raw) =>
    createVenue(
      exchange,
      FACTORIES[exchange].fake({
        [exchange === 'binance' ? 'networks' : 'chains']: {
          bsc: { [field]: raw, ...(exchange === 'bybit' ? { chainDeposit: '1' } : {}) },
        },
      }),
    );

  test(`${exchange} ${field}: only a decimal string is used (exactly); a JSON number, an exponent form or a non-string holds ${code}; missing assumes nothing`, async () => {
    const violations = [];
    // A decimal string, as the response's JSON wrote it, is used exactly.
    const exact = parsed('{"v":"0.5000000000000000001"}').v;
    const value = read(await venueWith(exact).networkStatus(NETWORKS.bsc));
    if (value?.value !== '0.5000000000000000001') violations.push(`string: ${JSON.stringify(value)}`);
    for (const [name, raw] of [
      ['a JSON number with more precision than a float (R2-6)', parsed('{"v":0.5000000000000000001}').v],
      ['a plain JSON number', parsed('{"v":2}').v],
      ['a JSON number in exponent form', parsed('{"v":5e-1}').v],
      ['an exponent-form string', '5e-1'],
      ['a boolean', true],
    ]) {
      const outcome = await venueWith(raw)
        .networkStatus(NETWORKS.bsc)
        .then(
          (status) => ({ value: read(status) }),
          (error) => ({ error }),
        );
      if (outcome.error?.code !== code || outcome.error.hold !== true) {
        violations.push(`${name}: ${JSON.stringify(outcome.value ?? outcome.error?.code)}`);
      } else if (typeof raw === 'number' && !/JSON number/.test(outcome.error.message)) {
        violations.push(`${name}: the reason does not say it is a JSON number`);
      }
    }
    const missing = read(await venueWith(undefined).networkStatus(NETWORKS.bsc));
    if (field === 'depositMin' ? missing.known !== false : missing !== null) {
      violations.push(`missing: ${JSON.stringify(missing)}`);
    }
    assert.deepEqual(violations, []);
  });
}

// Review round 4, I6: the default network choice skips a network the account does not list (as it
// skips a disabled or busy one); only a read failure or malformed data holds; with none usable, the
// hold names each network and why. A named network keeps its explicit hold. On 8cc130c an account
// listing only Arbitrum held NETWORK_NOT_LISTED for BSC instead of choosing Arbitrum (R2-5).
for (const [exchange, f] of Object.entries(FACTORIES)) {
  const key = exchange === 'binance' ? 'networks' : 'chains';
  const listing = (rows) => f.fake({ [key]: rows });
  const chooseError = (venue, named = null) =>
    chooseNetwork(venue, named).then(
      () => null,
      (error) => error,
    );

  test(`${exchange}: default choice — only Arbitrum listed (enabled): Arbitrum (R2-5); a named BSC keeps its hold`, async () => {
    const venue = createVenue(exchange, listing({ bsc: null, arbitrum: { [f.enable]: f.on } }));
    assert.equal((await chooseNetwork(venue, null)).network.key, 'arbitrum');
    assert.equal(await holdCode(chooseNetwork(venue, 'bsc')), 'NETWORK_NOT_LISTED');
    assert.equal((await chooseNetwork(venue, 'arbitrum')).network.key, 'arbitrum');
  });

  test(`${exchange}: default choice — BSC not listed, Arbitrum disabled, or nothing listed: hold naming each network and why`, async () => {
    const disabled = await chooseError(
      createVenue(exchange, listing({ bsc: null, arbitrum: { [f.enable]: f.off } })),
    );
    assert.equal(disabled?.code, 'NO_NETWORK_ENABLED');
    assert.match(disabled.message, /BNB Smart Chain \(BEP20\): not listed/);
    assert.match(disabled.message, /Arbitrum One: .*(disabled|suspended)/);
    const none = await chooseError(createVenue(exchange, listing({ bsc: null, arbitrum: null })));
    assert.equal(none?.code, 'NO_NETWORK_ENABLED');
    assert.match(none.message, /BNB Smart Chain \(BEP20\): not listed/);
    assert.match(none.message, /Arbitrum One: not listed/);
  });

  test(`${exchange}: default choice — an unlisted BSC is skipped, but a read failure or malformed data still holds`, async () => {
    const skipped = createVenue(exchange, listing({ bsc: null, arbitrum: { [f.enable]: f.on } }));
    assert.equal((await chooseNetwork(skipped, null)).network.key, 'arbitrum');
    const failing = f.fake({ error: { message: 'timeout' } });
    assert.match((await chooseError(createVenue(exchange, failing))).message, /timeout/);
    const wrongContract = listing({
      bsc: { [f.enable]: f.on, contractAddress: '0x0000000000000000000000000000000000000001' },
      arbitrum: { [f.enable]: f.on },
    });
    assert.equal(
      await holdCode(chooseNetwork(createVenue(exchange, wrongContract), null)),
      'CONTRACT_MISMATCH',
    );
    const duplicated = f.fake();
    if (exchange === 'binance') {
      const readCoins = duplicated.sapiGetCapitalConfigGetall.bind(duplicated);
      duplicated.sapiGetCapitalConfigGetall = async () => {
        const coins = await readCoins();
        const usdt = coins.find((coin) => coin.coin === 'USDT');
        usdt.networkList.push({ ...usdt.networkList[0] });
        return coins;
      };
    } else {
      const readInfo = duplicated.privateGetV5AssetCoinQueryInfo.bind(duplicated);
      duplicated.privateGetV5AssetCoinQueryInfo = async (params) => {
        const answer = await readInfo(params);
        answer.result.rows[0].chains.push({ ...answer.result.rows[0].chains[0] });
        return answer;
      };
    }
    assert.equal(await holdCode(chooseNetwork(createVenue(exchange, duplicated), null)), 'AMBIGUOUS_ROWS');
  });
}
