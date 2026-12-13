// Phase C, step 4b: Bybit withdrawals from the Funding account (FUND) with forceChain=1 and feeType=0 (the amount
// is what arrives), in a unified trading account; a lost answer is found again by address, chain, amount and
// time, and a row that another open withdrawal may own is not evidence.

import assert from 'node:assert/strict';
import test from 'node:test';
import { NETWORKS } from '../src/networks.mjs';
import { answer, freshState, HOT_WALLET, lost, TX, withdrawContract } from './withdraw-contract.mjs';
import { fakeChain, prepareAndSend, receiptPaying, withdrawRig } from './withdraw-rig.mjs';

const ok = (result) => ({ retCode: 0, retMsg: 'OK', result, retExtInfo: {}, time: Date.now() });
const fail = (retCode, retMsg = 'refused') =>
  answer(200, { retCode, retMsg, result: {}, retExtInfo: {}, time: 1 });

function chain(network, options) {
  return {
    chainType: network.label,
    chain: network.ids.bybit,
    chainDeposit: '1',
    chainWithdraw: options.enabled === false ? '0' : '1',
    withdrawFee: options.fee ?? '0.8',
    withdrawMin: '1',
    minAccuracy: network.key === 'bsc' ? '8' : '6',
    withdrawPercentageFee: options.percent ?? '0',
    contractAddress: network.usdt.toLowerCase(),
    confirmation: '15',
  };
}

let ids = 0;
function routes(state) {
  return {
    'GET /v5/account/info': ok({ unifiedMarginStatus: 5, marginMode: 'REGULAR_MARGIN' }),
    'GET /v5/asset/transfer/query-account-coin-balance': ok({
      accountType: 'FUND',
      balance: { coin: 'USDT', walletBalance: state.free, transferBalance: state.free },
    }),
    'GET /v5/asset/coin/query-info': ok({
      rows: [
        {
          coin: 'USDT',
          name: 'USDT',
          chains: ['bsc', 'arbitrum']
            .filter((key) => state[key] !== null)
            .map((key) => chain(NETWORKS[key], state[key])),
        },
      ],
    }),
    'POST /v5/asset/withdraw/create': (request) => {
      if (state.send) return state.send(request);
      ids += 1;
      state.history.push(row(request.body, String(ids)));
      return ok({ id: String(ids) });
    },
    'GET /v5/asset/withdraw/query-record': (request) =>
      state.records
        ? ok(state.records(request))
        : ok({
            rows: state.history.filter(
              (entry) => !request.query.withdrawID || entry.withdrawId === request.query.withdrawID,
            ),
            nextPageCursor: '',
          }),
  };
}

function row(body, withdrawId) {
  return {
    coin: 'USDT',
    chain: body.chain,
    amount: body.amount,
    txID: '',
    status: 'Pending',
    toAddress: body.address,
    tag: '',
    withdrawFee: '0.8',
    createTime: String(Date.now()),
    updateTime: String(Date.now()),
    withdrawId,
    withdrawType: 0,
  };
}

withdrawContract({
  exchange: 'bybit',
  label: 'Bybit',
  feeMode: 'on_top',
  fee: '0.8',
  percentFee: true,
  modes: [{ name: 'UTA 2.0', mode: 'uta-5', source: 'FUND', routes }],
  sendRoute: 'POST /v5/asset/withdraw/create',
  expectRequest(sent, plan, record) {
    assert.deepEqual(
      {
        coin: sent.coin,
        chain: sent.chain,
        address: sent.address,
        amount: sent.amount,
        forceChain: sent.forceChain,
        accountType: sent.accountType,
        feeType: sent.feeType,
        requestId: sent.requestId,
      },
      {
        coin: 'USDT',
        chain: plan.network.exchangeChain,
        address: HOT_WALLET,
        amount: '12.5',
        forceChain: 1,
        accountType: 'FUND',
        feeType: 0,
        requestId: record.clientId,
      },
    );
    assert.match(sent.requestId, /^[0-9a-f]{32}$/);
    assert.equal(typeof sent.timestamp, 'number');
  },
  refusal: (code) => () => fail(code),
  refusals: [
    [131085, 'WITHDRAW_EXCEEDS_AVAILABLE'],
    [131097, 'WITHDRAW_DISABLED'],
    [131093, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [131083, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [131098, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [10005, 'WITHDRAW_PERMISSION_MISSING', 'Wallet: Withdraw'],
    [10010, 'WITHDRAW_PERMISSION_MISSING', "this server's IP on the key's IP whitelist"],
    [131095, 'WITHDRAW_LIMIT_EXCEEDED'],
    [131088, 'WITHDRAW_LIMIT_EXCEEDED'],
    [131086, 'WITHDRAW_LIMIT_EXCEEDED'],
    [131089, 'WITHDRAW_LOCKED'],
    [131090, 'WITHDRAW_LOCKED'],
    [131096, 'WITHDRAW_REFUSED'],
    // Repair round 2: Bybit's other documented withdrawal and request rejections (docs/v5/error).
    [131066, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [131002, 'WITHDRAW_REFUSED'],
    ...[131004, 131065].map((code) => [code, 'WITHDRAW_REFUSED']),
    ...[131067, 131068, 131069, 131070, 131071, 131072, 131073, 131074].map((code) => [
      code,
      'WITHDRAW_REFUSED',
    ]),
    ...[131075, 131076, 131077, 131078, 131079, 131081].map((code) => [code, 'WITHDRAW_REFUSED']),
    [131080, 'WITHDRAW_REFUSED'],
    [131084, 'WITHDRAW_REFUSED'],
    ...[131087, 131091, 131092, 131094].map((code) => [code, 'WITHDRAW_REFUSED']),
    ...[10001, 10002, 10003, 10004, 10006, 10007, 10008, 10009, 10017, 10024, 10027, 10028].map((code) => [
      code,
      'WITHDRAW_REFUSED',
    ]),
  ],
  undocumented: 131999,
  statuses: {
    pending: ['SecurityCheck', 'Pending', 'MoreInformationRequired'],
    failed: ['CancelByUser', 'Reject', 'Fail'],
    success: ['success', 'BlockchainConfirmed'],
    unknown: 'Unknown',
  },
  setStatus(entry, status, { tx }) {
    entry.status = status;
    if (tx !== undefined) entry.txID = tx;
  },
  lostRow: (state, planned) =>
    row(
      { chain: planned.plan.network.exchangeChain, amount: planned.plan.amount, address: HOT_WALLET },
      '777',
    ),
});

test('Bybit: a row that another open withdrawal of the same amount may own is not evidence; the claimed row is skipped', async () => {
  const state = freshState({ send: lost });
  const rig = await withdrawRig('bybit', routes(state));
  const first = await prepareAndSend(rig);
  const second = await prepareAndSend(rig);
  assert.equal(first.sent.status, 'unknown');
  assert.equal(second.sent.status, 'unknown');
  state.history.push(row({ chain: 'BSC', amount: '10', address: HOT_WALLET }, '901'));
  const rivalled = await rig.status(first.planned.withdrawalId);
  assert.equal(rivalled.status, 'unknown', JSON.stringify(rivalled));
  assert.match(rivalled.message, /another open withdrawal/);
  // Another address, chain or amount is no candidate.
  state.history.length = 0;
  state.history.push(
    row({ chain: 'BSC', amount: '10', address: '0x0000000000000000000000000000000000000001' }, '902'),
  );
  state.history.push(row({ chain: 'ARBI', amount: '10', address: HOT_WALLET }, '903'));
  state.history.push(row({ chain: 'BSC', amount: '11', address: HOT_WALLET }, '904'));
  assert.equal((await rig.status(first.planned.withdrawalId)).status, 'unknown');
  assert.equal(rig.sent('POST', '/v5/asset/withdraw/create').length, 2);
});

test('Bybit: an accepted withdrawal is followed by its withdrawID; a classic account holds ACCOUNT_MODE_UNKNOWN', async () => {
  const state = freshState();
  const rig = await withdrawRig('bybit', routes(state));
  const { planned, sent } = await prepareAndSend(rig);
  assert.equal(sent.exchangeId, state.history[0].withdrawId);
  state.history.unshift(row({ chain: 'BSC', amount: '10', address: HOT_WALLET }, 'other'));
  assert.equal((await rig.status(planned.withdrawalId)).exchangeId, sent.exchangeId);
  const classic = routes(freshState());
  classic['GET /v5/account/info'] = ok({ unifiedMarginStatus: 1 });
  const held = await (await withdrawRig('bybit', classic)).prepare();
  assert.equal(held.error, 'ACCOUNT_MODE_UNKNOWN');
  // An empty withdrawFee: Bybit documents that the coin does not support withdrawal on that chain.
  const empty = await withdrawRig('bybit', routes(freshState({ bsc: { fee: '' } })));
  assert.equal((await empty.prepare()).plan.network.key, 'arbitrum');
});

const SENDS = ['POST', '/v5/asset/withdraw/create'];

test('Bybit: 131002 at the send is refused (WITHDRAW_REFUSED), names both documented causes and the address book, and quotes retMsg; one send', async () => {
  const retMsg = 'Withdraw address chain or destination tag are not equal';
  const state = freshState({ send: () => fail(131002, retMsg) });
  const rig = await withdrawRig('bybit', routes(state));
  const { planned, sent } = await prepareAndSend(rig);
  assert.equal(sent.status, 'refused', JSON.stringify(sent));
  assert.equal(sent.error, 'WITHDRAW_REFUSED');
  assert.equal(sent.exchangeCode, '131002');
  assert.equal(sent.nothingWithdrawn, true);
  assert.match(sent.message, /Nothing was withdrawn/);
  assert.doesNotMatch(sent.message, /undocumented/);
  // Bybit's own message is quoted next to the documented texts of the code.
  assert.ok(sent.exchangeText.includes(`"${retMsg}"`), sent.exchangeText);
  assert.match(sent.exchangeText, /Parameter error/);
  assert.match(sent.exchangeText, /address chain or destination tag/);
  assert.ok(sent.message.includes(`"${retMsg}"`), sent.message);
  // What the owner checks: the hot wallet in Bybit's address book, as a USDT entry on that network.
  assert.match(sent.message, /address book/);
  assert.match(sent.message, /USDT on that network/);
  assert.equal(rig.sent(...SENDS).length, 1);
  const record = rig.journal.readWithdrawal(planned.withdrawalId).record;
  assert.equal(record.state, 'refused');
  assert.ok(record.outcome.exchangeText.includes(`"${retMsg}"`), record.outcome.exchangeText);
  // withdraw_status only reads: still refused, still one send.
  const status = await rig.status(planned.withdrawalId);
  assert.equal(status.status, 'refused', JSON.stringify(status));
  assert.equal(rig.sent(...SENDS).length, 1);
});

test('Bybit: a refusal without a usable retMsg (missing, empty, not a string) gives the documented text only', async () => {
  const bodies = [
    { retCode: 131002, result: {}, retExtInfo: {}, time: 1 },
    { retCode: 131002, retMsg: '', result: {}, retExtInfo: {}, time: 1 },
    { retCode: 131002, retMsg: 42, result: {}, retExtInfo: {}, time: 1 },
  ];
  const texts = [];
  for (const payload of bodies) {
    const rig = await withdrawRig('bybit', routes(freshState({ send: () => answer(200, payload) })));
    const { sent } = await prepareAndSend(rig);
    assert.equal(sent.status, 'refused', JSON.stringify(sent));
    assert.equal(sent.error, 'WITHDRAW_REFUSED');
    assert.equal(sent.nothingWithdrawn, true);
    assert.doesNotMatch(sent.exchangeText, /"/, sent.exchangeText);
    assert.match(sent.exchangeText, /Parameter error/);
    texts.push(sent.exchangeText);
  }
  assert.equal(new Set(texts).size, 1);
  // The same code with a retMsg: the documented text, then Bybit's message.
  const rig = await withdrawRig('bybit', routes(freshState({ send: () => fail(131002, 'Parameter error') })));
  const { sent } = await prepareAndSend(rig);
  assert.ok(sent.exchangeText.startsWith(texts[0]), sent.exchangeText);
  assert.ok(sent.exchangeText.endsWith('"Parameter error"'), sent.exchangeText);
});

test('Bybit: codes whose documented text does not exclude a created withdrawal stay unknown', async () => {
  for (const code of [131001, 131003, 131082, 131099, 10000, 10014, 10016, 10018]) {
    const rig = await withdrawRig('bybit', routes(freshState({ send: () => fail(code, 'some text') })));
    const { sent } = await prepareAndSend(rig);
    assert.equal(sent.status, 'unknown', `${code}: ${JSON.stringify(sent)}`);
    assert.equal(sent.nothingWithdrawn, undefined, String(code));
    assert.doesNotMatch(sent.message, /[Nn]othing was withdrawn/, String(code));
    assert.equal(sent.exchangeCode, String(code));
    assert.equal(rig.sent(...SENDS).length, 1, String(code));
  }
});

test('Bybit: a documented refusal code with HTTP 5XX stays unknown', async () => {
  const payload = { retCode: 131002, retMsg: 'Parameter error', result: {}, retExtInfo: {}, time: 1 };
  const rig = await withdrawRig('bybit', routes(freshState({ send: () => answer(502, payload) })));
  const { sent } = await prepareAndSend(rig);
  assert.equal(sent.status, 'unknown', JSON.stringify(sent));
  assert.doesNotMatch(sent.message, /[Nn]othing was withdrawn/);
});

// Follow-up spec v1, decision 1: Bybit's record read. Its documentation example carries a non-empty
// nextPageCursor even for a complete answer, and the owner's live check (build 283d137) saw one withdrawal listed
// 10 times: the same page, read once per page of the limit.
const RECORDS = ['GET', '/v5/asset/withdraw/query-record'];

/** Every record read answers with the history rows that match its withdrawID, and the same non-empty cursor. */
const repeatingCursor = (state) => (request) => ({
  rows: state.history.filter(
    (entry) => !request.query.withdrawID || entry.withdrawId === request.query.withdrawID,
  ),
  nextPageCursor: 'same-cursor',
});

const arbitrumChain = () =>
  fakeChain({
    receipts: {
      [TX]: receiptPaying({ token: NETWORKS.arbitrum.usdt, to: HOT_WALLET, value: 10_000_000n }),
    },
  });

test('Bybit, known id: one record read per lookup, its cursor is not followed, and the row decides (pending, then arrived)', async () => {
  const state = freshState();
  state.records = repeatingCursor(state);
  const rig = await withdrawRig('bybit', routes(state));
  const { planned, sent } = await prepareAndSend(rig, { network: 'arbitrum' });
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  const before = rig.sent(...RECORDS).length;
  const pending = await rig.status(planned.withdrawalId);
  assert.equal(pending.status, 'pending', JSON.stringify(pending));
  const reads = rig.sent(...RECORDS).slice(before);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].withdrawID, sent.exchangeId);
  assert.equal(reads[0].cursor, undefined);
  state.history[0].status = 'success';
  state.history[0].txID = TX;
  rig.chain = arbitrumChain();
  const arrived = await rig.status(planned.withdrawalId);
  assert.equal(arrived.status, 'arrived', JSON.stringify(arrived));
  assert.equal(arrived.arrivedAmount, '10');
  assert.equal(rig.sent(...RECORDS).length, before + 2);
  assert.equal(rig.sent(...SENDS).length, 1);
});

test('Bybit, known id: a record that build 283d137 journaled as unknown (listed 10 times) reaches arrived on the next status', async () => {
  const state = freshState();
  state.records = repeatingCursor(state);
  const rig = await withdrawRig('bybit', routes(state));
  const { planned, sent } = await prepareAndSend(rig, { network: 'arbitrum' });
  const id = sent.exchangeId;
  // The record as resolveRecord at 283d137 saved it for this case.
  const { record } = rig.journal.readWithdrawal(planned.withdrawalId);
  rig.journal.saveWithdrawal({
    ...record,
    state: 'unknown',
    outcome: {
      exchangeId: id,
      state: 'unknown',
      notListed: false,
      exchangeText: `Bybit accepted the withdrawal (id ${id}) but its withdrawal records list it 10 times`,
      checkedAt: new Date().toISOString(),
    },
  });
  assert.equal(rig.journal.readWithdrawal(planned.withdrawalId).record.state, 'unknown');
  state.history[0].status = 'success';
  state.history[0].txID = TX;
  rig.chain = arbitrumChain();
  const arrived = await rig.status(planned.withdrawalId);
  assert.equal(arrived.status, 'arrived', JSON.stringify(arrived));
  assert.equal(arrived.exchangeId, id);
  assert.equal(rig.journal.readWithdrawal(planned.withdrawalId).record.state, 'arrived');
  assert.equal(rig.sent(...SENDS).length, 1);
});

test('Bybit, paged read: the same page with the same cursor counts its row once and stops after 2 reads', async () => {
  const state = freshState({ send: lost });
  state.records = repeatingCursor(state);
  const rig = await withdrawRig('bybit', routes(state));
  const { planned, sent } = await prepareAndSend(rig);
  assert.equal(sent.status, 'unknown');
  state.history.push(row({ chain: 'BSC', amount: '10', address: HOT_WALLET }, '777'));
  const before = rig.sent(...RECORDS).length;
  const found = await rig.status(planned.withdrawalId);
  assert.equal(found.status, 'pending', JSON.stringify(found));
  assert.ok(rig.sent(...RECORDS).length - before <= 2, String(rig.sent(...RECORDS).length - before));
  assert.equal(rig.sent(...SENDS).length, 1);
});

test('Bybit, paged read: a new cursor whose page adds no row ends the read', async () => {
  const state = freshState({ send: lost });
  let page = 0;
  state.records = () => {
    page += 1;
    return { rows: [...state.history], nextPageCursor: `cursor-${page}` };
  };
  const rig = await withdrawRig('bybit', routes(state));
  const { planned } = await prepareAndSend(rig);
  state.history.push(row({ chain: 'BSC', amount: '10', address: HOT_WALLET }, '777'));
  const before = rig.sent(...RECORDS).length;
  const found = await rig.status(planned.withdrawalId);
  assert.equal(found.status, 'pending', JSON.stringify(found));
  assert.equal(rig.sent(...RECORDS).length - before, 2);
});

test('Bybit, paged read: two different pages are both read', async () => {
  const state = freshState({ send: lost });
  const other = row({ chain: 'BSC', amount: '3', address: HOT_WALLET }, '700');
  state.records = (request) =>
    request.query.cursor === 'page-2'
      ? { rows: state.history, nextPageCursor: '' }
      : { rows: [other], nextPageCursor: 'page-2' };
  const rig = await withdrawRig('bybit', routes(state));
  const { planned } = await prepareAndSend(rig);
  state.history.push(row({ chain: 'BSC', amount: '10', address: HOT_WALLET }, '777'));
  const before = rig.sent(...RECORDS).length;
  const found = await rig.status(planned.withdrawalId);
  assert.equal(found.status, 'pending', JSON.stringify(found));
  const reads = rig.sent(...RECORDS).slice(before);
  assert.deepEqual(
    reads.map((read) => read.cursor),
    [undefined, 'page-2'],
  );
});

test('Bybit: two rows with one withdrawId that differ in status answer unknown, in both reads', async () => {
  // Known id.
  const known = freshState();
  known.records = () => ({
    rows: [known.history[0], { ...known.history[0], status: 'success', txID: TX }],
    nextPageCursor: '',
  });
  const rig = await withdrawRig('bybit', routes(known));
  const { planned, sent } = await prepareAndSend(rig);
  assert.equal(sent.status, 'pending');
  const conflicting = await rig.status(planned.withdrawalId);
  assert.equal(conflicting.status, 'unknown', JSON.stringify(conflicting));
  assert.equal(conflicting.exchangeId, sent.exchangeId);
  // The same rows, identical: counted once.
  known.records = () => ({ rows: [known.history[0], { ...known.history[0] }], nextPageCursor: '' });
  assert.equal((await rig.status(planned.withdrawalId)).status, 'pending');
  // Paged read (the answer was lost).
  const paged = freshState({ send: lost });
  const lostRig = await withdrawRig('bybit', routes(paged));
  const lostOne = await prepareAndSend(lostRig);
  const found = row({ chain: 'BSC', amount: '10', address: HOT_WALLET }, '777');
  paged.history.push(found, { ...found, status: 'Reject' });
  const unsure = await lostRig.status(lostOne.planned.withdrawalId);
  assert.equal(unsure.status, 'unknown', JSON.stringify(unsure));
  paged.history.pop();
  assert.equal((await lostRig.status(lostOne.planned.withdrawalId)).status, 'pending');
  assert.equal(lostRig.sent(...SENDS).length, 1);
});
