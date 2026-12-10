// Slice 2: Bitget (Classic) deposit side through the real pinned ccxt (local transport), from the
// documented response shapes (GET /api/v2/spot/public/coins, /api/v2/spot/wallet/deposit-address,
// /api/v2/spot/wallet/deposit-records).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { chooseNetwork } from '../src/venues/choose.mjs';
import { ADDRESS, DAY, HASH, OTHER_HASH, outcome, wiredVenue } from './wired.mjs';

const { bsc, arbitrum } = NETWORKS;
const COINS = '/api/v2/spot/public/coins';
const ADDRESSES = '/api/v2/spot/wallet/deposit-address';
const RECORDS = '/api/v2/spot/wallet/deposit-records';
const ok = (data) => ({ code: '00000', msg: 'success', requestTime: String(Date.now()), data });

function chain(network, fields = {}) {
  return {
    chain: network.ids.bitget,
    needTag: 'false',
    withdrawable: 'true',
    rechargeable: 'true',
    withdrawFee: '0.5',
    extraWithdrawFee: '0',
    depositConfirm: '15',
    withdrawConfirm: '15',
    minDepositAmount: '0.01',
    minWithdrawAmount: '10',
    browserUrl: 'https://example.invalid/tx/',
    contractAddress: network.usdt.toLowerCase(),
    withdrawStep: '0',
    withdrawMinScale: '6',
    congestion: 'normal',
    ...fields,
  };
}

let nextId = 1000;
function record(fields = {}) {
  nextId -= 1;
  return {
    orderId: String(nextId),
    tradeId: HASH,
    coin: 'USDT',
    type: 'deposit',
    size: '2.000000',
    status: 'success',
    toAddress: ADDRESS,
    dest: 'on_chain',
    chain: 'BEP20',
    fromAddress: ADDRESS,
    cTime: String(Date.now() - 60_000),
    uTime: String(Date.now() - 60_000),
    ...fields,
  };
}

function bitget({ chains, address, records = [], recordsText } = {}) {
  return {
    [`GET ${COINS}`]: ok([
      {
        coinId: '2',
        coin: 'USDT',
        transfer: 'true',
        chains: chains ?? [chain(bsc), chain(arbitrum)],
        areaCoin: 'no',
      },
    ]),
    [`GET ${ADDRESSES}`]: (request) =>
      ok(
        address ?? {
          coin: 'USDT',
          address: ADDRESS,
          chain: request.query.chain,
          tag: '',
          url: 'https://example.invalid/tx/',
        },
      ),
    [`GET ${RECORDS}`]:
      recordsText ??
      ((request) => {
        const start = Number(request.query.startTime);
        const end = Number(request.query.endTime);
        if (end - start > 90 * DAY) return { status: 400, text: '{"code":"40034","msg":"range"}' };
        const below = request.query.idLessThan === undefined ? Infinity : Number(request.query.idLessThan);
        return ok(
          records
            .filter(
              (row) =>
                Number(row.cTime) >= start &&
                Number(row.cTime) <= end &&
                (request.query.idLessThan === undefined || Number(row.orderId) < below),
            )
            .sort((a, b) => Number(b.orderId) - Number(a.orderId))
            .slice(0, Number(request.query.limit)),
        );
      }),
  };
}

const since = () => Date.now() - 60 * 60_000;

test('bitget: network status (BEP20 / ArbitrumOne, minDepositAmount, flags as "true"/"false") and choice', async () => {
  const { venue } = await wiredVenue('bitget', bitget());
  const status = await venue.networkStatus(bsc);
  assert.deepEqual([status.enabled, status.minimum.value], [true, '0.01']);
  assert.equal((await chooseNetwork(venue)).network.key, 'bsc');
  const closed = await wiredVenue(
    'bitget',
    bitget({ chains: [chain(bsc, { rechargeable: 'false' }), chain(arbitrum)] }),
  );
  assert.equal((await chooseNetwork(closed.venue)).network.key, 'arbitrum');
  const none = await wiredVenue(
    'bitget',
    bitget({ chains: [chain(bsc, { rechargeable: false }), chain(arbitrum, { rechargeable: 'false' })] }),
  );
  const held = await outcome(chooseNetwork(none.venue));
  assert.equal(held.error.code, 'NO_NETWORK_ENABLED');
  assert.match(held.error.message, /BNB Smart Chain \(BEP20\): .*disabled.*Arbitrum One: .*disabled/);
  for (const [chains, code] of [
    [[chain(bsc, { contractAddress: `0x${'1'.repeat(40)}` })], 'CONTRACT_MISMATCH'],
    [[chain(bsc, { rechargeable: 'yes' })], 'DEPOSIT_FLAG_UNREADABLE'],
    [[chain(bsc, { needTag: 'true' })], 'MEMO_REQUIRED'],
    [[chain(bsc, { minDepositAmount: 0.01 })], 'DEPOSIT_MINIMUM_UNREADABLE'],
    [[chain(bsc, { chain: 'BSC' })], 'NETWORK_NOT_LISTED'],
  ]) {
    const wired = await wiredVenue('bitget', bitget({ chains }));
    assert.equal(
      (await outcome(wired.venue.networkStatus(bsc))).error?.code,
      code,
      JSON.stringify(chains[0]),
    );
  }
});

test('bitget: deposit address asked with chain BEP20 (not ccxt BSC); none, memo, other chain', async () => {
  const { venue, requests } = await wiredVenue('bitget', bitget());
  assert.equal((await venue.depositAddress(bsc)).address, ADDRESS);
  assert.deepEqual([requests.at(-1).query.coin, requests.at(-1).query.chain], ['USDT', 'BEP20']);
  for (const [address, code] of [
    [{ coin: 'USDT', address: '', chain: 'BEP20', tag: '' }, 'DEPOSIT_ADDRESS_MISSING'],
    [{ coin: 'USDT', address: ADDRESS, chain: 'BEP20', tag: '9876' }, 'MEMO_REQUIRED'],
    [{ coin: 'USDT', address: ADDRESS, chain: 'BSC', tag: '' }, 'WRONG_CHAIN'],
    [{ coin: 'USDC', address: ADDRESS, chain: 'BEP20', tag: '' }, 'WRONG_COIN'],
  ]) {
    const wired = await wiredVenue('bitget', bitget({ address }));
    assert.equal((await outcome(wired.venue.depositAddress(bsc))).error?.code, code, JSON.stringify(address));
  }
  // Bitget answers one address object per chain, so "several rows" cannot occur.
});

test('bitget: history status mapping', async () => {
  for (const [status, expected] of [
    ['success', 'credited'],
    ['pending', 'pending'],
    ['fail', 'failed'],
    ['pending_review', 'unknown'],
  ]) {
    const { venue } = await wiredVenue('bitget', bitget({ records: [record({ status })] }));
    const found = await venue.findDeposit(arbitrum, HASH, { since: since() });
    assert.equal(found?.status, expected, status);
    assert.equal(found.amount, '2.000000');
    assert.equal(found.network, 'BEP20');
  }
  const typed = await wiredVenue('bitget', bitget({ records: [record({ status: 1 })] }));
  assert.equal(
    (await outcome(typed.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
});

test('bitget: complete search in 90-day windows paged by idLessThan; incomplete searches', async () => {
  const old = Date.now() - 100 * DAY;
  const done = await wiredVenue('bitget', bitget({ records: [record({ tradeId: OTHER_HASH })] }));
  assert.equal(await done.venue.findDeposit(bsc, HASH, { since: old }), null);
  const asked = done.requests.filter((r) => r.path === RECORDS);
  assert.equal(asked.length, 2);
  assert.ok(
    asked.every(
      (r) => r.query.coin === 'USDT' && Number(r.query.endTime) - Number(r.query.startTime) <= 90 * DAY,
    ),
  );

  const many = Array.from({ length: 150 }, () => record({ tradeId: OTHER_HASH }));
  const paged = await wiredVenue('bitget', bitget({ records: [...many, record()] }));
  assert.equal((await paged.venue.findDeposit(bsc, HASH, { since: since() })).status, 'credited');
  const cursors = paged.requests.filter((r) => r.path === RECORDS).map((r) => r.query.idLessThan);
  assert.equal(cursors[0], undefined);
  assert.ok(cursors[1]);

  const bad = await wiredVenue('bitget', bitget({ records: [record({ tradeId: 9 })] }));
  assert.equal(
    (await outcome(bad.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'HISTORY_INCOMPLETE',
  );
  const noCursor = await wiredVenue(
    'bitget',
    bitget({
      records: Array.from({ length: 100 }, () => record({ tradeId: OTHER_HASH, orderId: undefined })),
    }),
  );
  assert.equal(
    (await outcome(noCursor.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'HISTORY_INCOMPLETE',
  );
  const huge = await wiredVenue(
    'bitget',
    bitget({ records: Array.from({ length: 2100 }, () => record({ tradeId: OTHER_HASH })) }),
  );
  assert.equal(
    (await outcome(huge.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'HISTORY_INCOMPLETE',
  );
  const notList = await wiredVenue('bitget', bitget({ recordsText: JSON.stringify(ok({ list: [] })) }));
  assert.equal(
    (await outcome(notList.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
  const coin = await wiredVenue('bitget', bitget({ records: [record({ coin: 'USDC' })] }));
  assert.equal(
    (await outcome(coin.venue.findDeposit(bsc, HASH, { since: since() }))).error.code,
    'BAD_RESPONSE',
  );
});

test('bitget: keyCheck names the read permission', async () => {
  const routes = bitget();
  routes[`GET ${RECORDS}`] = {
    status: 400,
    text: '{"code":"40014","msg":"Incorrect permissions","requestTime":1}',
  };
  const { venue } = await wiredVenue('bitget', routes);
  const got = await outcome(venue.keyCheck());
  assert.equal(got.error.code, 'KEY_CANNOT_READ');
  assert.match(got.error.message, /read/i);
});

// Repair round 1, item 6: the echoed `chain` is compared with the requested id case-insensitively;
// an empty or missing echo still holds WRONG_CHAIN.
test('bitget: the address chain echo is compared case-insensitively; empty or missing is WRONG_CHAIN', async () => {
  for (const [echo, network, expected] of [
    ['bep20', bsc, ADDRESS],
    ['Bep20', bsc, ADDRESS],
    ['arbitrumone', arbitrum, ADDRESS],
    ['', bsc, 'WRONG_CHAIN'],
    [undefined, bsc, 'WRONG_CHAIN'],
    [null, bsc, 'WRONG_CHAIN'],
    ['bsc', bsc, 'WRONG_CHAIN'],
  ]) {
    const address = { coin: 'USDT', address: ADDRESS, chain: echo, tag: '' };
    const { venue } = await wiredVenue('bitget', bitget({ address }));
    const got = await outcome(venue.depositAddress(network));
    assert.equal(got.value?.address ?? got.error?.code, expected, JSON.stringify(echo));
  }
});

// Follow-ups, decision 7: a deposit record with an empty or blank tradeId is skipped and counted.
test('bitget: records with an empty or blank tradeId are skipped and counted; a match still wins', async () => {
  const blank = await wiredVenue(
    'bitget',
    bitget({ records: [record({ tradeId: '' }), record({ tradeId: ' ' })] }),
  );
  assert.deepEqual(await blank.venue.findDeposit(bsc, HASH, { since: since() }), {
    notListed: true,
    withoutHash: 2,
  });
  const both = await wiredVenue('bitget', bitget({ records: [record({ tradeId: '' }), record()] }));
  assert.equal((await both.venue.findDeposit(bsc, HASH, { since: since() })).status, 'credited');
});
