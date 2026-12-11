// Slice 2: OKX deposit side through the real pinned ccxt (local transport), from the documented
// response shapes (https://www.okx.com/docs-v5/en/ Funding account: GET /api/v5/asset/currencies,
// /api/v5/asset/deposit-address, /api/v5/asset/deposit-history).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { chooseNetwork } from '../src/venues/choose.mjs';
import { ADDRESS, DAY, HASH, OTHER_HASH, outcome, wiredVenue } from './wired.mjs';

const { bsc, arbitrum } = NETWORKS;
const CURRENCIES = '/api/v5/asset/currencies';
const ADDRESSES = '/api/v5/asset/deposit-address';
const HISTORY = '/api/v5/asset/deposit-history';
const ok = (data) => ({ code: '0', msg: '', data });
const CHAIN = 'USDT-Arbitrum One';

function currency(fields = {}) {
  return {
    ccy: 'USDT',
    chain: CHAIN,
    name: 'Tether',
    canDep: true,
    canWd: true,
    canInternal: true,
    minDep: '0.00000001',
    minWd: '0.1',
    ctAddr: arbitrum.usdt.toLowerCase(),
    needTag: false,
    mainNet: false,
    depEstOpenTime: '',
    ...fields,
  };
}

function addressRow(fields = {}) {
  return {
    chain: CHAIN,
    ctAddr: arbitrum.usdt.slice(-6).toLowerCase(),
    ccy: 'USDT',
    to: '6',
    addr: ADDRESS,
    selected: true,
    ...fields,
  };
}

function deposit(fields = {}) {
  return {
    actualDepBlkConfirm: '20',
    amt: '2',
    areaCodeFrom: '',
    ccy: 'USDT',
    chain: CHAIN,
    depId: '88001',
    from: '',
    fromWdId: '',
    state: '2',
    to: ADDRESS,
    ts: String(Date.now() - 60_000),
    txId: HASH,
    ...fields,
  };
}

function okx({ currencies, addresses, deposits = [], historyText } = {}) {
  return {
    [`GET ${CURRENCIES}`]: ok(
      currencies ?? [
        currency(),
        currency({ chain: 'USDT-ERC20', ctAddr: '0xdac17f958d2ee523a2206206994597c13d831ec7' }),
      ],
    ),
    [`GET ${ADDRESSES}`]: ok(
      addresses ?? [addressRow(), addressRow({ chain: 'USDT-ERC20', ctAddr: '831ec7' })],
    ),
    [`GET ${HISTORY}`]:
      historyText ??
      ((request) => {
        const { txId, after, limit = '100' } = request.query;
        return ok(
          deposits
            .filter((row) => txId === undefined || row.txId === txId)
            .filter((row) => after === undefined || Number(row.ts) < Number(after))
            .sort((a, b) => Number(b.ts) - Number(a.ts))
            .slice(0, Number(limit)),
        );
      }),
  };
}

const since = () => Date.now() - 60 * 60_000;

test('okx: BSC is not listed (no request); Arbitrum status, minDep, ctAddr; the choice picks Arbitrum', async () => {
  const { venue, requests } = await wiredVenue('okx', okx());
  assert.equal((await outcome(venue.networkStatus(bsc))).error.code, 'NETWORK_NOT_LISTED');
  assert.equal(requests.length, 0);
  const status = await venue.networkStatus(arbitrum);
  assert.deepEqual(
    [status.enabled, status.minimum.value, status.contractUnconfirmed],
    [true, '0.00000001', undefined],
  );
  assert.equal(requests[0].query.ccy, 'USDT');
  const chosen = await chooseNetwork(venue);
  assert.equal(chosen.network.key, 'arbitrum');
  assert.equal((await outcome(chooseNetwork(venue, 'bsc'))).error.code, 'NETWORK_NOT_LISTED');
  const closed = await wiredVenue('okx', okx({ currencies: [currency({ canDep: false })] }));
  const held = await outcome(chooseNetwork(closed.venue));
  assert.equal(held.error.code, 'NO_NETWORK_ENABLED');
  assert.match(held.error.message, /BNB Smart Chain \(BEP20\): not listed.*Arbitrum One: .*disabled/);
  for (const [currencies, code] of [
    [[currency({ ctAddr: '111111' })], 'CONTRACT_MISMATCH'],
    [[currency({ canDep: 'true' })], 'DEPOSIT_FLAG_UNREADABLE'],
    [[currency({ minDep: 2 })], 'DEPOSIT_MINIMUM_UNREADABLE'],
    [[currency({ chain: 'USDT-Arbitrum Nova' })], 'NETWORK_NOT_LISTED'],
  ]) {
    const wired = await wiredVenue('okx', okx({ currencies }));
    assert.equal((await outcome(wired.venue.networkStatus(arbitrum))).error?.code, code);
  }
});

test('okx: deposit address: the selected row; none, several selected, memo, wrong contract suffix', async () => {
  const { venue } = await wiredVenue(
    'okx',
    okx({ addresses: [addressRow({ selected: false, addr: `0x${'4'.repeat(40)}` }), addressRow()] }),
  );
  assert.equal((await venue.depositAddress(arbitrum)).address, ADDRESS);
  for (const [addresses, code] of [
    [[addressRow({ chain: 'USDT-ERC20' })], 'DEPOSIT_ADDRESS_MISSING'],
    [[addressRow({ selected: false })], 'AMBIGUOUS_ROWS'],
    [[addressRow(), addressRow({ addr: `0x${'2'.repeat(40)}` })], 'AMBIGUOUS_ROWS'],
    [[addressRow({ memo: '42' })], 'MEMO_REQUIRED'],
    [[addressRow({ tag: '42' })], 'MEMO_REQUIRED'],
    [[addressRow({ ctAddr: '999999' })], 'CONTRACT_MISMATCH'],
    [[addressRow({ selected: 'true' })], 'AMBIGUOUS_ROWS'],
  ]) {
    const wired = await wiredVenue('okx', okx({ addresses }));
    assert.equal(
      (await outcome(wired.venue.depositAddress(arbitrum))).error?.code,
      code,
      JSON.stringify(addresses),
    );
  }
});

test('okx: history state mapping (documented strings of digits, or JSON integers)', async () => {
  for (const [state, expected] of [
    ['0', 'pending'],
    ['1', 'credited'],
    ['2', 'credited'],
    [2, 'credited'],
    ['8', 'held'],
    ['11', 'held'],
    ['12', 'held'],
    ['13', 'held'],
    ['14', 'held'],
    ['17', 'held'],
    ['99', 'unknown'],
  ]) {
    const { venue, requests } = await wiredVenue('okx', okx({ deposits: [deposit({ state })] }));
    const found = await venue.findDeposit(arbitrum, HASH, { since: since() });
    assert.equal(found?.status, expected, JSON.stringify(state));
    assert.equal(found.amount, '2');
    assert.equal(found.network, CHAIN);
    assert.equal(requests[0].query.txId, HASH);
  }
  const typed = await wiredVenue('okx', okx({ deposits: [deposit({ state: 'two' })] }));
  assert.equal(
    (await outcome(typed.venue.findDeposit(arbitrum, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
});

test('okx: txId query, then pages by after down to the plan; null after a complete search; incomplete', async () => {
  const done = await wiredVenue('okx', okx({ deposits: [deposit({ txId: OTHER_HASH })] }));
  assert.equal(await done.venue.findDeposit(arbitrum, HASH, { since: since() }), null);
  assert.equal(done.requests.length, 2);

  const upper = HASH.toUpperCase().replace('0X', '');
  const older = Array.from({ length: 150 }, (_, i) =>
    deposit({ txId: OTHER_HASH, ts: String(Date.now() - 1000 - i) }),
  );
  const paged = await wiredVenue(
    'okx',
    okx({ deposits: [...older, deposit({ txId: upper, ts: String(Date.now() - 5 * 60_000) })] }),
  );
  assert.equal((await paged.venue.findDeposit(arbitrum, HASH, { since: since() })).status, 'credited');
  const afters = paged.requests.filter((r) => r.path === HISTORY).map((r) => r.query.after);
  assert.equal(afters.length, 3);

  const stop = Array.from({ length: 100 }, () =>
    deposit({ txId: OTHER_HASH, ts: String(Date.now() - 3 * DAY) }),
  );
  const beyond = await wiredVenue('okx', okx({ deposits: stop }));
  assert.equal(
    await beyond.venue.findDeposit(arbitrum, HASH, { since: since() }),
    null,
    'a full page older than the plan ends the search',
  );

  const endless = Array.from({ length: 2500 }, (_, i) =>
    deposit({ txId: OTHER_HASH, ts: String(Date.now() - 1000 - i) }),
  );
  const capped = await wiredVenue('okx', okx({ deposits: endless }));
  assert.equal(
    (await outcome(capped.venue.findDeposit(arbitrum, HASH, { since: since() }))).error.code,
    'HISTORY_INCOMPLETE',
  );
  const bad = await wiredVenue(
    'okx',
    okx({ deposits: [deposit({ txId: OTHER_HASH }), deposit({ txId: 12 })] }),
  );
  assert.equal(
    (await outcome(bad.venue.findDeposit(arbitrum, HASH, { since: since() }))).error.code,
    'HISTORY_INCOMPLETE',
  );
  const notList = await wiredVenue(
    'okx',
    okx({ historyText: JSON.stringify({ code: '0', msg: '', data: {} }) }),
  );
  assert.equal(
    (await outcome(notList.venue.findDeposit(arbitrum, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
  const coin = await wiredVenue('okx', okx({ deposits: [deposit({ ccy: 'USDC' })] }));
  assert.equal(
    (await outcome(coin.venue.findDeposit(arbitrum, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
});

test('okx: keyCheck names the Read permission', async () => {
  const routes = okx();
  routes[`GET ${HISTORY}`] = {
    status: 401,
    text: '{"code":"50111","msg":"Invalid OK-ACCESS-KEY","data":[]}',
  };
  const { venue } = await wiredVenue('okx', routes);
  const got = await outcome(venue.keyCheck());
  assert.equal(got.error.code, 'KEY_CANNOT_READ');
  assert.match(got.error.message, /Read/);
});

// Follow-ups, decision 7: a deposit record with an empty or blank txId is skipped and counted.
test('okx: records with an empty or blank txId are skipped and counted; a match still wins', async () => {
  const blank = await wiredVenue(
    'okx',
    okx({ deposits: [deposit({ txId: '' }), deposit({ txId: ' ', depId: '88002' })] }),
  );
  assert.deepEqual(await blank.venue.findDeposit(arbitrum, HASH, { since: since() }), {
    notListed: true,
    withoutHash: 2,
  });
  const both = await wiredVenue(
    'okx',
    okx({ deposits: [deposit({ txId: '' }), deposit({ depId: '88003' })] }),
  );
  assert.equal((await both.venue.findDeposit(arbitrum, HASH, { since: since() })).status, 'credited');
});
