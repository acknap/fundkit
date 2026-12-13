// Slice 2: Gate deposit side through the real pinned ccxt (local transport), from the documented
// response shapes (Gate API v4: GET /wallet/currency_chains, /wallet/deposit_address,
// /wallet/deposits; models CurrencyChain, DepositAddress, MultiChainAddressItem, DepositRecord).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { chooseNetwork } from '../src/venues/choose.mjs';
import { ADDRESS, DAY, HASH, OTHER_HASH, outcome, wiredVenue } from './wired.mjs';
import { confirm, prepare, world } from './world.mjs';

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

function gate({ chains, addresses, answer = {}, deposits = [], depositsText } = {}) {
  return {
    [`GET ${CHAINS}`]: chains ?? [chainRow(bsc), chainRow(arbitrum), { ...chainRow(bsc), chain: 'ETH' }],
    [`GET ${ADDRESSES}`]: {
      currency: 'USDT',
      address: 'multichain',
      multichain_addresses: addresses ?? [addressRow(bsc), addressRow(arbitrum)],
      ...answer,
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
    // The account mode topup_prepare reads for the automatic transfer (on by default).
    'GET /api/v4/unified/unified_mode': { mode: 'classic', settings: {} },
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
  const flagError = (await outcome(flag.venue.networkStatus(bsc))).error;
  assert.equal(flagError.code, 'DEPOSIT_FLAG_UNREADABLE');
  assert.match(flagError.message, /cannot tell whether deposits are open there/);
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

// Repair round 1, item 1 (decision 6): Gate's `min_deposit_amount` on the deposit-address answer is
// used only when it is unambiguous for the chain: exactly one multichain_addresses row, for the
// chosen chain, whose address is the top-level address. Otherwise the minimum is unknown.
test('gate: min_deposit_amount is the minimum only when the address answer is unambiguous for the chain', async () => {
  const single = { address: ADDRESS, min_deposit_amount: '1' };
  const one = await wiredVenue('gate', gate({ addresses: [addressRow(bsc)], answer: single }));
  const read = await one.venue.depositAddress(bsc);
  assert.deepEqual([read.minimum.known, read.minimum.value], [true, '1']);
  assert.match(read.minimum.field, /min_deposit_amount/);
  const ambiguous = [
    ['two rows', { addresses: [addressRow(bsc), addressRow(arbitrum)], answer: single }],
    [
      'top-level address differs',
      { addresses: [addressRow(bsc)], answer: { address: `0x${'3'.repeat(40)}`, min_deposit_amount: '1' } },
    ],
    ['top-level "multichain"', { addresses: [addressRow(bsc)], answer: { min_deposit_amount: '1' } }],
  ];
  for (const [what, shape] of ambiguous) {
    const { venue } = await wiredVenue('gate', gate(shape));
    const got = await venue.depositAddress(bsc);
    assert.equal(got.address, ADDRESS, what);
    assert.equal(got.minimum.known, false, what);
  }
  // Unambiguous but not a decimal JSON string: no guess, a hold.
  const number = await wiredVenue(
    'gate',
    gate({ addresses: [addressRow(bsc)], answer: { address: ADDRESS, min_deposit_amount: 1 } }),
  );
  const unreadable = (await outcome(number.venue.depositAddress(bsc))).error;
  assert.equal(unreadable?.code, 'DEPOSIT_MINIMUM_UNREADABLE');
  // Repair round 2, item 3: the exchange is named once.
  assert.match(unreadable.message, /^Gate deposit_address min_deposit_amount for USDT on /);
  assert.doesNotMatch(unreadable.message, /Gate Gate/);
  // Unambiguous without the field: unknown.
  const absent = await wiredVenue(
    'gate',
    gate({ addresses: [addressRow(bsc)], answer: { address: ADDRESS } }),
  );
  assert.equal((await absent.venue.depositAddress(bsc)).minimum.known, false);
});

test('gate: 0.5 USDT below an unambiguous min_deposit_amount "1" holds at prepare: no card, no send', async (t) => {
  const cards = [];
  const routes = gate();
  const shapes = {
    unambiguous: {
      ...routes[`GET ${ADDRESSES}`],
      address: ADDRESS,
      min_deposit_amount: '1',
      multichain_addresses: [addressRow(bsc)],
    },
    ambiguous: { ...routes[`GET ${ADDRESSES}`], min_deposit_amount: '1' },
  };
  let shape = 'unambiguous';
  routes[`GET ${ADDRESSES}`] = () => shapes[shape];
  const wired = await wiredVenue('gate', routes);
  const w = await world(t, {
    elicit: (params) => {
      cards.push(params);
      return { action: 'accept', content: { decision: 'approve' } };
    },
    exchangeClients: { gate: wired.client },
  });
  const session = await w.open();
  const below = (await prepare(session, { exchange: 'gate', amount: '0.5' })).answer;
  assert.equal(below.error, 'BELOW_DEPOSIT_MINIMUM', JSON.stringify(below));
  assert.match(below.message, /min_deposit_amount/);
  const at = (await prepare(session, { exchange: 'gate', amount: '1' })).answer;
  assert.equal(at.status, 'planned', JSON.stringify(at));
  assert.deepEqual([at.plan.depositMinimum.known, at.plan.depositMinimum.value], [true, '1']);
  // Control: the same minimum in an ambiguous answer (two rows, top-level "multichain") is not used.
  shape = 'ambiguous';
  const unknown = (await prepare(session, { exchange: 'gate', amount: '0.5' })).answer;
  assert.equal(unknown.status, 'planned', JSON.stringify(unknown));
  assert.equal(unknown.plan.depositMinimum.known, false);
  assert.equal(cards.length, 0);
  assert.equal(await w.hotTxCount('bsc'), 0);
  assert.equal(await w.hotTxCount('arbitrum'), 0);
});

// Repair round 2, item 1: the top-level address and the row address are compared as validated EVM
// address values, so a lowercase top-level spelling of the checksummed row address is the same address.
test('gate: lowercase top-level address, checksummed row: 0.5 below min_deposit_amount "1" holds, no card, no send', async (t) => {
  const cards = [];
  const routes = gate({
    addresses: [addressRow(bsc, { address: ADDRESS })],
    answer: { address: ADDRESS.toLowerCase(), min_deposit_amount: '1' },
  });
  assert.notEqual(ADDRESS, ADDRESS.toLowerCase());
  const wired = await wiredVenue('gate', routes);
  const w = await world(t, {
    elicit: (params) => {
      cards.push(params);
      return { action: 'accept', content: { decision: 'approve' } };
    },
    exchangeClients: { gate: wired.client },
  });
  const session = await w.open();
  const below = (await prepare(session, { exchange: 'gate', amount: '0.5' })).answer;
  assert.equal(below.error, 'BELOW_DEPOSIT_MINIMUM', JSON.stringify(below));
  assert.match(below.message, /min_deposit_amount/);
  assert.equal(cards.length, 0);
  assert.equal(await w.hotTxCount('bsc'), 0);
  assert.equal(await w.hotTxCount('arbitrum'), 0);
});

// Repair round 1, item 3 (decision 4): a chain whose currency-chain row sets `is_tag` needs a tag,
// whether or not the address row carries a payment_id; fundkit never sends one.
test('gate: is_tag on the chosen chain holds MEMO_REQUIRED even without a payment_id', async () => {
  for (const isTag of [1, '1']) {
    const { venue } = await wiredVenue(
      'gate',
      gate({ chains: [chainRow(bsc, { is_tag: isTag }), chainRow(arbitrum)] }),
    );
    assert.equal((await outcome(venue.networkStatus(bsc))).error?.code, 'MEMO_REQUIRED', String(isTag));
    assert.equal((await outcome(chooseNetwork(venue))).error?.code, 'MEMO_REQUIRED', String(isTag));
  }
  for (const isTag of [0, '0']) {
    const { venue } = await wiredVenue('gate', gate({ chains: [chainRow(bsc, { is_tag: isTag })] }));
    assert.equal((await venue.networkStatus(bsc)).enabled, true, String(isTag));
  }
  const odd = await wiredVenue('gate', gate({ chains: [chainRow(bsc, { is_tag: true })] }));
  const oddError = (await outcome(odd.venue.networkStatus(bsc))).error;
  assert.equal(oddError?.code, 'DEPOSIT_FLAG_UNREADABLE');
  // Repair round 2, item 4: an unreadable is_tag is about the tag, not whether deposits are open.
  assert.match(oddError.message, /cannot tell whether a tag is required/);
  assert.doesNotMatch(oddError.message, /deposits are open/);
});

test('gate: is_tag 1 with a valid address and no payment_id: topup_prepare holds MEMO_REQUIRED, zero sends', async (t) => {
  const cards = [];
  const wired = await wiredVenue(
    'gate',
    gate({
      chains: [chainRow(bsc, { is_tag: 1 }), chainRow(arbitrum)],
      addresses: [addressRow(bsc), addressRow(arbitrum)],
    }),
  );
  const w = await world(t, {
    elicit: (params) => {
      cards.push(params);
      return { action: 'accept', content: { decision: 'approve' } };
    },
    exchangeClients: { gate: wired.client },
  });
  const session = await w.open();
  const held = (await prepare(session, { exchange: 'gate', amount: '2' })).answer;
  assert.equal(held.error, 'MEMO_REQUIRED', JSON.stringify(held));
  const named = (await prepare(session, { exchange: 'gate', amount: '2', network: 'bsc' })).answer;
  assert.equal(named.error, 'MEMO_REQUIRED', JSON.stringify(named));
  assert.equal(cards.length, 0);
  assert.equal(await w.hotTxCount('bsc'), 0);
  assert.equal(await w.hotTxCount('arbitrum'), 0);
});

// Follow-ups, decision 7: a deposit record with an empty or blank txid is skipped and counted.
test('gate: records with an empty or blank txid are skipped and counted; a match still wins', async () => {
  const blank = await wiredVenue(
    'gate',
    gate({ deposits: [deposit({ txid: '' }), deposit({ txid: '  ' })] }),
  );
  assert.deepEqual(await blank.venue.findDeposit(bsc, HASH, { since: since() }), {
    notListed: true,
    withoutHash: 2,
  });
  const both = await wiredVenue('gate', gate({ deposits: [deposit({ txid: '' }), deposit()] }));
  assert.equal((await both.venue.findDeposit(bsc, HASH, { since: since() })).status, 'credited');
});

// Follow-ups, decision 12: topup_confirm applies the address read's min_deposit_amount again. A
// minimum raised while the card was open holds (BELOW_DEPOSIT_MINIMUM); nothing is signed and the
// plan stays confirmable.
test('gate: min_deposit_amount raised above the amount at confirm holds BELOW_DEPOSIT_MINIMUM; nothing signed', async (t) => {
  const state = { min: '1' };
  const routes = gate({ addresses: [addressRow(bsc)] });
  routes[`GET ${ADDRESSES}`] = () => ({
    currency: 'USDT',
    address: addressRow(bsc).address,
    min_deposit_amount: state.min,
    multichain_addresses: [addressRow(bsc)],
  });
  const wired = await wiredVenue('gate', routes);
  const w = await world(t, { exchangeClients: { gate: wired.client } });
  const session = await w.open();
  const planned = (await prepare(session, { exchange: 'gate', amount: '2' })).answer;
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  assert.equal(planned.plan.depositMinimum.value, '1');
  state.min = '3';
  const held = (await confirm(session, planned.plan.planId)).answer;
  assert.equal(held.error, 'BELOW_DEPOSIT_MINIMUM', JSON.stringify(held));
  assert.equal(held.nothingSent, true);
  assert.match(held.message, /min_deposit_amount/);
  assert.equal(await w.hotTxCount('bsc'), 0);
  // Back at 1, the same plan is still confirmable and is sent.
  state.min = '1';
  const sent = (await confirm(session, planned.plan.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  assert.equal((await w.outgoing()).length, 1);
});
