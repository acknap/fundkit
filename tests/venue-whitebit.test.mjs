// Slice 2: WhiteBIT deposit side through the real pinned ccxt (local transport), from the
// documented response shapes (GET /api/v4/public/assets, POST /api/v4/main-account/address,
// POST /api/v4/main-account/history).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { chooseNetwork } from '../src/venues/choose.mjs';
import { body } from './helpers.mjs';
import { ADDRESS, HASH, OTHER_HASH, outcome, wiredVenue } from './wired.mjs';
import { confirm, prepare, world } from './world.mjs';

const { bsc, arbitrum } = NETWORKS;
const ASSETS = '/api/v4/public/assets';
const ADDRESS_PATH = '/api/v4/main-account/address';
const HISTORY = '/api/v4/main-account/history';

function usdt(fields = {}) {
  return {
    name: 'Tether US',
    unified_cryptoasset_id: 825,
    can_withdraw: true,
    can_deposit: true,
    min_withdraw: '5',
    max_withdraw: '0',
    maker_fee: '0.1',
    taker_fee: '0.1',
    min_deposit: '0',
    max_deposit: '0',
    currency_precision: 6,
    is_memo: false,
    memo: { deposit: false, withdraw: false },
    networks: { deposits: ['ERC20', 'TRC20', 'BEP20', 'ARBITRUM'], withdraws: ['ERC20'], default: 'ERC20' },
    limits: { deposit: { BEP20: { min: '1' }, ARBITRUM: { min: '0.5', max: '1000' } }, withdraw: {} },
    confirmations: { BEP20: 15, ARBITRUM: 20 },
    ...fields,
  };
}

function record(fields = {}) {
  return {
    address: ADDRESS,
    unique_id: null,
    createdAt: Math.floor(Date.now() / 1000),
    currency: 'Tether US',
    ticker: 'USDT',
    method: 1,
    amount: '2',
    description: '',
    memo: '',
    fee: '0',
    status: 3,
    network: 'BEP20',
    transactionHash: HASH.slice(2),
    transaction_id: '5e112b38-9652-11ed-a1eb-0242ac120002',
    details: null,
    confirmations: { actual: 15, required: 15 },
    ...fields,
  };
}

function required(fields = {}) {
  return {
    fixedFee: '0',
    flexFee: { maxFee: '0', minFee: '0', percent: '0' },
    maxAmount: '0',
    minAmount: '1',
    ...fields,
  };
}

function whitebit({ asset, account, records = [], historyText, ...answer } = {}) {
  return {
    [`GET ${ASSETS}`]: { BTC: { name: 'Bitcoin', can_deposit: true }, USDT: asset ?? usdt() },
    [`POST ${ADDRESS_PATH}`]: {
      account: account ?? { address: ADDRESS, memo: '' },
      required: required(),
      ...answer,
    },
    [`POST ${HISTORY}`]:
      historyText ??
      ((request) => {
        const { offset = 0, limit = 50 } = request.body;
        if (offset + limit > 10000) return { status: 422, text: '{"code":0,"message":"Offset is too big"}' };
        return { limit, offset, records: records.slice(offset, offset + limit), total: records.length };
      }),
  };
}

const since = () => Date.now() - 60 * 60_000;

test('whitebit: network status: limits.deposit min, contract not confirmed, network choice', async () => {
  const { venue } = await wiredVenue('whitebit', whitebit());
  const status = await venue.networkStatus(bsc);
  assert.deepEqual(
    [status.enabled, status.minimum.known, status.minimum.value, status.contractUnconfirmed],
    [true, true, '1', true],
  );
  assert.equal((await venue.networkStatus(arbitrum)).minimum.value, '0.5');
  assert.equal((await chooseNetwork(venue)).network.key, 'bsc');

  const noBsc = await wiredVenue(
    'whitebit',
    whitebit({ asset: usdt({ networks: { deposits: ['ARBITRUM'] } }) }),
  );
  assert.equal((await chooseNetwork(noBsc.venue)).network.key, 'arbitrum');
  const none = await wiredVenue('whitebit', whitebit({ asset: usdt({ can_deposit: false, networks: {} }) }));
  const held = await outcome(chooseNetwork(none.venue));
  assert.equal(held.error.code, 'NO_NETWORK_ENABLED');
  assert.match(held.error.message, /BNB Smart Chain \(BEP20\): .*Arbitrum One: /);
  const noMin = await wiredVenue('whitebit', whitebit({ asset: usdt({ limits: undefined }) }));
  assert.equal((await noMin.venue.networkStatus(bsc)).minimum.known, false);
});

test('whitebit: unreadable deposit flag, memo required, numeric minimum', async () => {
  const flag = await wiredVenue('whitebit', whitebit({ asset: usdt({ can_deposit: 'true' }) }));
  assert.equal((await outcome(flag.venue.networkStatus(bsc))).error.code, 'DEPOSIT_FLAG_UNREADABLE');
  const memo = await wiredVenue(
    'whitebit',
    whitebit({ asset: usdt({ memo: { deposit: true, withdraw: true } }) }),
  );
  assert.equal((await outcome(memo.venue.networkStatus(bsc))).error.code, 'MEMO_REQUIRED');
  const number = await wiredVenue(
    'whitebit',
    whitebit({ asset: usdt({ limits: { deposit: { BEP20: { min: 1 } } } }) }),
  );
  const unreadable = (await outcome(number.venue.networkStatus(bsc))).error;
  assert.equal(unreadable.code, 'DEPOSIT_MINIMUM_UNREADABLE');
  // Repair round 2, item 3: the exchange is named once.
  assert.match(unreadable.message, /^WhiteBIT assets limits\.deposit\[network\]\.min for USDT on /);
  assert.doesNotMatch(unreadable.message, /WhiteBIT WhiteBIT/);
  const gone = await wiredVenue('whitebit', { [`GET ${ASSETS}`]: { BTC: {} } });
  assert.equal((await outcome(gone.venue.networkStatus(bsc))).error.code, 'NETWORK_NOT_LISTED');
});

test('whitebit: deposit address: one, none, memo required; the request names ticker and network', async () => {
  const one = await wiredVenue('whitebit', whitebit());
  const read = await one.venue.depositAddress(arbitrum);
  assert.equal(read.address, ADDRESS);
  assert.deepEqual([one.requests.at(-1).body.ticker, one.requests.at(-1).body.network], ['USDT', 'ARBITRUM']);
  for (const [account, code] of [
    [{ address: '', memo: '' }, 'DEPOSIT_ADDRESS_MISSING'],
    [{ memo: '' }, 'DEPOSIT_ADDRESS_MISSING'],
    [{ address: ADDRESS, memo: '12345' }, 'MEMO_REQUIRED'],
    [{ address: 5, memo: '' }, 'BAD_RESPONSE'],
  ]) {
    const { venue } = await wiredVenue('whitebit', whitebit({ account }));
    assert.equal((await outcome(venue.depositAddress(bsc))).error?.code, code, JSON.stringify(account));
  }
  // WhiteBIT does not answer with a list, so "several rows" cannot occur; the reply is one account.
});

test('whitebit: history status mapping (documented codes; JSON integers or strings of digits)', async () => {
  const cases = [
    [3, 'credited'],
    [7, 'credited'],
    [29, 'pending'],
    [15, 'pending'],
    [23, 'pending'],
    [5, 'held'],
    [21, 'held'],
    [22, 'held'],
    [26, 'held'],
    [27, 'held'],
    [28, 'held'],
    [4, 'failed'],
    [9, 'failed'],
    ['3', 'credited'],
    ['21', 'held'],
    [99, 'unknown'],
  ];
  for (const [status, expected] of cases) {
    const { venue } = await wiredVenue('whitebit', whitebit({ records: [record({ status })] }));
    const found = await venue.findDeposit(bsc, HASH, { since: since() });
    assert.equal(found?.status, expected, JSON.stringify(status));
    assert.equal(found.amount, '2');
    assert.equal(found.network, 'BEP20');
  }
  for (const status of ['abc', 3.5, '-1', true]) {
    const { venue } = await wiredVenue('whitebit', whitebit({ records: [record({ status })] }));
    assert.equal(
      (await outcome(venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
      'BAD_RESPONSE',
    );
  }
});

test('whitebit: not found after a complete search; stops at records older than the plan; incomplete searches', async () => {
  const old = Math.floor((Date.now() - 2 * 86400_000) / 1000);
  const many = Array.from({ length: 250 }, (_, i) =>
    record({ transactionHash: OTHER_HASH, createdAt: old - i }),
  );
  const done = await wiredVenue(
    'whitebit',
    whitebit({ records: [record({ transactionHash: OTHER_HASH }), ...many] }),
  );
  assert.equal(await done.venue.findDeposit(bsc, HASH, { since: since() }), null);
  assert.equal(
    done.requests.filter((r) => r.path === HISTORY).length,
    1,
    'stops once records predate the plan',
  );
  assert.deepEqual(
    [done.requests.at(-1).body.transactionMethod, done.requests.at(-1).body.ticker],
    [1, 'USDT'],
  );

  const recent = Array.from({ length: 150 }, () => record({ transactionHash: OTHER_HASH }));
  const paged = await wiredVenue('whitebit', whitebit({ records: [...recent, record()] }));
  assert.equal((await paged.venue.findDeposit(bsc, HASH, { since: since() })).status, 'credited');

  const endless = Array.from({ length: 10_100 }, () => record({ transactionHash: OTHER_HASH }));
  const capped = await wiredVenue('whitebit', whitebit({ records: endless }));
  const got = await outcome(capped.venue.findDeposit(bsc, HASH, { since: since() }));
  assert.equal(got.error.code, 'HISTORY_INCOMPLETE');
  const unreadable = await wiredVenue('whitebit', whitebit({ records: [record({ transactionHash: null })] }));
  assert.equal(
    (await outcome(unreadable.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'HISTORY_INCOMPLETE',
  );
  const notList = await wiredVenue('whitebit', whitebit({ historyText: '{"limit":100,"offset":0}' }));
  assert.equal(
    (await outcome(notList.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
  const coin = await wiredVenue('whitebit', whitebit({ records: [record({ ticker: 'USDC' })] }));
  assert.equal(
    (await outcome(coin.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
});

test('whitebit: keyCheck names the endpoint access the key needs', async () => {
  const routes = whitebit();
  // The answer ccxt 4.5.95 records for a key without that endpoint enabled (whitebit.js exceptions).
  routes[`POST ${HISTORY}`] = {
    status: 401,
    text: '{"code":4,"message":"This API Key is not authorized to perform this action."}',
  };
  const { venue } = await wiredVenue('whitebit', routes);
  const got = await outcome(venue.keyCheck());
  assert.equal(got.error.code, 'KEY_CANNOT_READ');
  assert.match(got.error.message, /main-account\/history/);
});

// Repair round 1, item 2 (decision 6): the network-specific address answer's `required.minAmount`
// is a minimum too; with the public limits.deposit[network].min, the higher of the two holds.
test('whitebit: the deposit address answer carries required.minAmount as a minimum', async () => {
  const one = await wiredVenue('whitebit', whitebit());
  const read = await one.venue.depositAddress(bsc);
  assert.deepEqual([read.minimum.known, read.minimum.value], [true, '1']);
  assert.match(read.minimum.field, /required\.minAmount/);
  const none = await wiredVenue('whitebit', whitebit({ required: undefined }));
  assert.equal((await none.venue.depositAddress(bsc)).minimum.known, false);
  const absent = await wiredVenue('whitebit', whitebit({ required: required({ minAmount: undefined }) }));
  assert.equal((await absent.venue.depositAddress(bsc)).minimum.known, false);
  const number = await wiredVenue('whitebit', whitebit({ required: required({ minAmount: 1 }) }));
  const unreadable = (await outcome(number.venue.depositAddress(bsc))).error;
  assert.equal(unreadable?.code, 'DEPOSIT_MINIMUM_UNREADABLE');
  // Repair round 2, item 3: the exchange is named once.
  assert.match(unreadable.message, /^WhiteBIT address required\.minAmount for USDT on /);
  assert.doesNotMatch(unreadable.message, /WhiteBIT WhiteBIT/);
});

test('whitebit: 0.5 USDT below required.minAmount "1" (no public limit) holds at prepare: no card, no send; the higher minimum holds', async (t) => {
  const cards = [];
  const state = { publicMin: undefined, minAmount: '1' };
  const routes = whitebit();
  routes[`GET ${ASSETS}`] = () => ({
    USDT: usdt({
      limits: {
        deposit: state.publicMin === undefined ? {} : { BEP20: { min: state.publicMin } },
        withdraw: {},
      },
    }),
  });
  routes[`POST ${ADDRESS_PATH}`] = () => ({
    account: { address: ADDRESS, memo: '' },
    required: required({ minAmount: state.minAmount }),
  });
  const wired = await wiredVenue('whitebit', routes);
  const w = await world(t, {
    elicit: (params) => {
      cards.push(params);
      return { action: 'accept', content: { decision: 'approve' } };
    },
    exchangeClients: { whitebit: wired.client },
  });
  const session = await w.open();
  const run = async (amount) => (await prepare(session, { exchange: 'whitebit', amount })).answer;

  const below = await run('0.5');
  assert.equal(below.error, 'BELOW_DEPOSIT_MINIMUM', JSON.stringify(below));
  assert.match(below.message, /required\.minAmount/);
  // Public 2, address 1: 2 holds.
  Object.assign(state, { publicMin: '2', minAmount: '1' });
  const underPublic = await run('1.5');
  assert.equal(underPublic.error, 'BELOW_DEPOSIT_MINIMUM', JSON.stringify(underPublic));
  assert.match(underPublic.message, /limits\.deposit/);
  // Public 1, address 3: 3 holds.
  Object.assign(state, { publicMin: '1', minAmount: '3' });
  const underAddress = await run('2');
  assert.equal(underAddress.error, 'BELOW_DEPOSIT_MINIMUM', JSON.stringify(underAddress));
  assert.match(underAddress.message, /required\.minAmount/);
  const fine = await run('3');
  assert.equal(fine.status, 'planned', JSON.stringify(fine));
  assert.deepEqual([fine.plan.depositMinimum.known, fine.plan.depositMinimum.value], [true, '3']);
  // Neither published: minimum unknown.
  Object.assign(state, { publicMin: undefined, minAmount: undefined });
  const unknown = await run('0.5');
  assert.equal(unknown.status, 'planned', JSON.stringify(unknown));
  assert.equal(unknown.plan.depositMinimum.known, false);
  assert.equal(cards.length, 0);
  assert.equal(await w.hotTxCount('bsc'), 0);
  assert.equal(await w.hotTxCount('arbitrum'), 0);
});

// Repair round 1, item 4 (decision 8): `network` is documented "string, nullable". Present and
// non-null, it must be the plan's network id; omitted or null, the record is accepted on hash,
// ticker and amount.
test('whitebit: history network omitted or null is accepted; another network is BAD_RESPONSE', async () => {
  const cases = [
    ['omitted', bsc, { network: undefined }, 'credited'],
    ['null', bsc, { network: null }, 'credited'],
    ['BEP20 on BSC', bsc, { network: 'BEP20' }, 'credited'],
    ['ARBITRUM on Arbitrum', arbitrum, { network: 'ARBITRUM' }, 'credited'],
    ['ERC20 on BSC', bsc, { network: 'ERC20' }, 'BAD_RESPONSE'],
    ['ARBITRUM on BSC', bsc, { network: 'ARBITRUM' }, 'BAD_RESPONSE'],
    ['bep20 on BSC', bsc, { network: 'bep20' }, 'BAD_RESPONSE'],
    ['empty string', bsc, { network: '' }, 'BAD_RESPONSE'],
    ['number', bsc, { network: 56 }, 'BAD_RESPONSE'],
  ];
  for (const [what, network, fields, expected] of cases) {
    const { venue } = await wiredVenue('whitebit', whitebit({ records: [record(fields)] }));
    const got = await outcome(venue.findDeposit(network, HASH, { since: since() }));
    assert.equal(got.value?.status ?? got.error?.code, expected, `${what}: ${got.error?.message}`);
    if (expected === 'credited') assert.equal(got.value.amount, '2', what);
  }
});

// Follow-ups, decision 1: 29 (credited, on hold) is a provisional credit: pending, never credited.
test('whitebit: 29 is pending and provisional; 3 and 7 are credited and final', async () => {
  for (const [status, expected, provisional] of [
    [29, 'pending', true],
    [3, 'credited', undefined],
    [7, 'credited', undefined],
  ]) {
    const { venue } = await wiredVenue('whitebit', whitebit({ records: [record({ status })] }));
    const found = await venue.findDeposit(bsc, HASH, { since: since() });
    assert.equal(found.status, expected, String(status));
    assert.equal(found.provisional, provisional, String(status));
    assert.equal(found.exchangeStatus.raw, status);
  }
});

// Follow-ups, decision 7: a history record with an empty or blank transactionHash is skipped and counted.
test('whitebit: records with an empty or blank transactionHash are skipped and counted; a match still wins', async () => {
  const blank = await wiredVenue(
    'whitebit',
    whitebit({ records: [record({ transactionHash: '' }), record({ transactionHash: ' ' })] }),
  );
  assert.deepEqual(await blank.venue.findDeposit(bsc, HASH, { since: since() }), {
    notListed: true,
    withoutHash: 2,
  });
  const both = await wiredVenue(
    'whitebit',
    whitebit({ records: [record({ transactionHash: '' }), record()] }),
  );
  assert.equal((await both.venue.findDeposit(bsc, HASH, { since: since() })).status, 'credited');
});

// Follow-ups, decision 12: topup_confirm applies the address read's required.minAmount again. A
// minimum raised while the card was open holds (BELOW_DEPOSIT_MINIMUM); nothing is signed and the
// plan stays confirmable.
test('whitebit: required.minAmount raised above the amount at confirm holds BELOW_DEPOSIT_MINIMUM; nothing signed', async (t) => {
  const state = { minAmount: '1' };
  const routes = whitebit();
  routes[`POST ${ADDRESS_PATH}`] = () => ({
    account: { address: ADDRESS, memo: '' },
    required: required({ minAmount: state.minAmount }),
  });
  const wired = await wiredVenue('whitebit', routes);
  const w = await world(t, { exchangeClients: { whitebit: wired.client } });
  const session = await w.open();
  const planned = (await prepare(session, { exchange: 'whitebit', amount: '2' })).answer;
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  state.minAmount = '2.5';
  const held = (await confirm(session, planned.plan.planId)).answer;
  assert.equal(held.error, 'BELOW_DEPOSIT_MINIMUM', JSON.stringify(held));
  assert.equal(held.nothingSent, true);
  assert.match(held.message, /required\.minAmount/);
  assert.equal(await w.hotTxCount('bsc'), 0);
  state.minAmount = '2';
  const sent = (await confirm(session, planned.plan.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
});

// Follow-ups, decision 1: topup_status of a WhiteBIT deposit in status 29 is pending, with the raw
// status and the note; credited only on 3 or 7.
test('whitebit: topup_status of status 29 is pending with the provisional note; 3 is credited without it', async (t) => {
  const records = [];
  const wired = await wiredVenue('whitebit', whitebit({ records }));
  const w = await world(t, { exchangeClients: { whitebit: wired.client } });
  const session = await w.open();
  const planned = (await prepare(session, { exchange: 'whitebit', amount: '2' })).answer;
  const sent = (await confirm(session, planned.plan.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  await w.outgoing();
  records.push(record({ transactionHash: sent.txHash.slice(2), status: 29 }));
  const status = async () => body(await session.call('topup_status', { planId: planned.plan.planId }));
  const provisional = await status();
  assert.equal(provisional.status, 'pending', JSON.stringify(provisional));
  assert.equal(provisional.exchangeStatus.raw, 29);
  assert.equal(
    provisional.exchangeNote,
    'credited provisionally by WhiteBIT; waiting for its final confirmation',
  );
  records[0] = record({ transactionHash: sent.txHash.slice(2), status: 3 });
  const credited = await status();
  assert.equal(credited.status, 'credited', JSON.stringify(credited));
  assert.equal(credited.exchangeNote, undefined);
});
