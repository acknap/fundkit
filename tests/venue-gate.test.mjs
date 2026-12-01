// Slice 2: Gate deposit side through the real pinned ccxt (local transport), from the documented
// response shapes (Gate API v4: GET /wallet/currency_chains, /wallet/deposit_address,
// /wallet/deposits; models CurrencyChain, DepositAddress, MultiChainAddressItem, DepositRecord).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { chooseNetwork } from '../src/venues/choose.mjs';
import { ADDRESS, DAY, HASH, OTHER_HASH, outcome, wiredVenue } from './wired.mjs';

const { bsc, arbitrum } = NETWORKS;
const CHAINS = '/api/v4/wallet/currency_chains';
const ADDRESSES = '/api/v4/wallet/deposit_address';
const DEPOSITS = '/api/v4/wallet/deposits';

function chainRow(network, fields = {}) {
  return {
    chain: network.ids.gate,
    name_cn: network.label,
    name_en: network.label,
    contract_address: network.usdt.toLowerCase(),
    is_disabled: 0,
    is_deposit_disabled: 0,
    is_withdraw_disabled: 0,
    decimal: String(network.decimals),
    ...fields,
  };
}

function addressRow(network, fields = {}) {
  return {
    chain: network.ids.gate,
    address: ADDRESS,
    payment_id: '',
    payment_name: '',
    obtain_failed: 0,
    ...fields,
  };
}

function deposit(fields = {}) {
  return {
    id: 'd33361395',
    txid: HASH,
    withdraw_order_id: '',
    timestamp: String(Math.floor(Date.now() / 1000)),
    amount: '2',
    currency: 'USDT',
    address: ADDRESS,
    memo: '',
    status: 'DONE',
    chain: 'BSC',
    ...fields,
  };
}

function gate({ chains, addresses, deposits = [], depositsText } = {}) {
  return {
    [`GET ${CHAINS}`]: chains ?? [chainRow(bsc), chainRow(arbitrum), { ...chainRow(bsc), chain: 'ETH' }],
    [`GET ${ADDRESSES}`]: {
      currency: 'USDT',
      address: 'multichain',
      multichain_addresses: addresses ?? [addressRow(bsc), addressRow(arbitrum)],
    },
    [`GET ${DEPOSITS}`]:
      depositsText ??
      ((request) => {
        const offset = Number(request.query.offset ?? 0);
        const limit = Number(request.query.limit ?? 100);
        const from = Number(request.query.from) * 1000;
        const to = Number(request.query.to) * 1000;
        if (to - from > 30 * DAY) {
          return { status: 400, text: '{"label":"INVALID_PARAM_VALUE","message":"range"}' };
        }
        return deposits
          .filter((row) => Number(row.timestamp) * 1000 >= from && Number(row.timestamp) * 1000 <= to)
          .slice(offset, offset + limit);
      }),
  };
}

const since = () => Date.now() - 60 * 60_000;

test('gate: network status, minimum unknown, and the chosen network (BSC, else Arbitrum, else both named)', async () => {
  const { venue, requests } = await wiredVenue('gate', gate());
  const status = await venue.networkStatus(bsc);
  assert.equal(status.enabled, true);
  assert.equal(status.minimum.known, false);
  assert.equal(requests[0].query.currency, 'USDT');
  assert.equal((await chooseNetwork(venue)).network.key, 'bsc');

  const closed = await wiredVenue(
    'gate',
    gate({ chains: [chainRow(bsc, { is_deposit_disabled: 1 }), chainRow(arbitrum)] }),
  );
  assert.equal((await chooseNetwork(closed.venue)).network.key, 'arbitrum');
  const none = await wiredVenue(
    'gate',
    gate({ chains: [chainRow(bsc, { is_disabled: '1' }), chainRow(arbitrum, { is_deposit_disabled: '1' })] }),
  );
  const held = await outcome(chooseNetwork(none.venue));
  assert.equal(held.error.code, 'NO_NETWORK_ENABLED');
  assert.match(held.error.message, /BNB Smart Chain \(BEP20\): .*disabled.*Arbitrum One: .*disabled/);
});

test('gate: wrong contract, unreadable flag, missing chain', async () => {
  const wrong = await wiredVenue(
    'gate',
    gate({ chains: [chainRow(bsc, { contract_address: `0x${'1'.repeat(40)}` })] }),
  );
  assert.equal((await outcome(wrong.venue.networkStatus(bsc))).error.code, 'CONTRACT_MISMATCH');
  const flag = await wiredVenue('gate', gate({ chains: [chainRow(bsc, { is_deposit_disabled: true })] }));
  assert.equal((await outcome(flag.venue.networkStatus(bsc))).error.code, 'DEPOSIT_FLAG_UNREADABLE');
  const absent = await wiredVenue('gate', gate({ chains: [chainRow(arbitrum)] }));
  assert.equal((await outcome(absent.venue.networkStatus(bsc))).error.code, 'NETWORK_NOT_LISTED');
  const blank = await wiredVenue('gate', gate({ chains: [chainRow(bsc, { contract_address: '' })] }));
  assert.equal((await blank.venue.networkStatus(bsc)).contractUnconfirmed, true);
});

test('gate: deposit address: one row, none, several, memo required, failed to obtain', async () => {
  const one = await wiredVenue('gate', gate());
  const read = await one.venue.depositAddress(arbitrum);
  assert.equal(read.address, ADDRESS);
  assert.equal(read.memo, null);
  assert.match(read.source, /deposit_address/);
  assert.equal(one.requests.at(-1).query.currency, 'USDT');

  const cases = [
    [[addressRow(arbitrum)], 'DEPOSIT_ADDRESS_MISSING'],
    [[addressRow(bsc), addressRow(bsc, { address: `0x${'2'.repeat(40)}` })], 'AMBIGUOUS_ROWS'],
    [[addressRow(bsc, { payment_id: '123', payment_name: 'Memo' })], 'MEMO_REQUIRED'],
    [[addressRow(bsc, { obtain_failed: '1', address: '' })], 'DEPOSIT_ADDRESS_MISSING'],
    [[addressRow(bsc, { obtain_failed: 'x' })], 'BAD_RESPONSE'],
  ];
  for (const [addresses, code] of cases) {
    const { venue } = await wiredVenue('gate', gate({ addresses }));
    const got = await outcome(venue.depositAddress(bsc));
    assert.equal(got.error?.code, code, `${JSON.stringify(addresses)} -> ${got.error?.message}`);
  }
});

test('gate: deposit history status mapping, codes as documented strings, refund_status held', async () => {
  const cases = [
    [{ status: 'DONE' }, 'credited'],
    [{ status: 'DEP_CREDITED' }, 'credited'],
    [{ status: 'PEND' }, 'pending'],
    [{ status: 'TRACK' }, 'pending'],
    [{ status: 'REVIEW' }, 'held'],
    [{ status: 'BLOCKED' }, 'held'],
    [{ status: 'MANUAL' }, 'held'],
    [{ status: 'DONE', refund_status: 'REFUNDING' }, 'held'],
    [{ status: 'INVALID' }, 'failed'],
    [{ status: 'SOMETHING' }, 'unknown'],
    [{ txid: HASH.toUpperCase().replace('0X', '0x') }, 'credited'],
  ];
  for (const [fields, status] of cases) {
    const { venue } = await wiredVenue('gate', gate({ deposits: [deposit(fields)] }));
    const found = await venue.findDeposit(bsc, HASH, { since: since() });
    assert.equal(found?.status, status, JSON.stringify(fields));
    assert.equal(found.amount, '2');
    assert.equal(found.network, 'BSC');
  }
});

test('gate: not found after a complete search; windows of at most 30 days; incomplete searches', async () => {
  const old = Date.now() - 70 * DAY;
  const empty = await wiredVenue('gate', gate({ deposits: [deposit({ txid: OTHER_HASH })] }));
  assert.equal(await empty.venue.findDeposit(bsc, HASH, { since: old }), null);
  const windows = empty.requests.filter((r) => r.path === DEPOSITS);
  assert.equal(windows.length, 3);
  for (const r of windows) assert.ok(Number(r.query.to) - Number(r.query.from) <= 30 * 86400);
  assert.ok(Number(windows[0].query.from) <= Math.floor(old / 1000));

  // A full page without the match leads to the next page.
  const many = Array.from({ length: 500 }, (_, i) => deposit({ txid: `0x${String(i).padStart(64, '0')}` }));
  const paged = await wiredVenue('gate', gate({ deposits: [...many, deposit()] }));
  assert.equal((await paged.venue.findDeposit(bsc, HASH, { since: since() })).status, 'credited');

  const unreadable = await wiredVenue('gate', gate({ deposits: [deposit({ txid: 5 })] }));
  assert.equal(
    (await outcome(unreadable.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'HISTORY_INCOMPLETE',
  );
  const notList = await wiredVenue('gate', gate({ depositsText: '{"rows":[]}' }));
  assert.equal(
    (await outcome(notList.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
  const capped = await wiredVenue(
    'gate',
    gate({ deposits: Array.from({ length: 30 * 500 }, () => deposit({ txid: OTHER_HASH })) }),
  );
  assert.equal(
    (await outcome(capped.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'HISTORY_INCOMPLETE',
  );
});

test('gate: a matched record without a currency or chain is BAD_RESPONSE; a number amount is unavailable', async () => {
  for (const fields of [{ chain: undefined }, { currency: 'USDC' }, { status: 3 }]) {
    const { venue } = await wiredVenue('gate', gate({ deposits: [deposit(fields)] }));
    assert.equal(
      (await outcome(venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
      'BAD_RESPONSE',
    );
  }
  const { venue } = await wiredVenue('gate', gate({ deposits: [deposit({ amount: 2 })] }));
  const found = await venue.findDeposit(bsc, HASH, { since: since() });
  assert.equal(found.amount, null);
  assert.match(found.amountUnavailable, /JSON number/);
});

test('gate: keyCheck names the permission on an authentication error', async () => {
  const routes = gate();
  routes[`GET ${DEPOSITS}`] = { status: 403, text: '{"label":"FORBIDDEN","message":"Not permitted"}' };
  const { venue } = await wiredVenue('gate', routes);
  const got = await outcome(venue.keyCheck());
  assert.equal(got.error.code, 'KEY_CANNOT_READ');
  assert.match(got.error.message, /Wallet.*read/i);
  const ok = await wiredVenue('gate', gate());
  await ok.venue.keyCheck();
});
