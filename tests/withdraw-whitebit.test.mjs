// Phase C, step 4h: WhiteBIT withdrawals from the main balance through /withdraw-pay (the fee on top) with the
// withdrawal id as uniqueId and the network named, on a real pinned ccxt client with a local transport.

import assert from 'node:assert/strict';
import test from 'node:test';
import { NETWORKS } from '../src/networks.mjs';
import { answer, freshState, HOT_WALLET, lost, withdrawContract } from './withdraw-contract.mjs';
import { prepareAndSend, withdrawRig } from './withdraw-rig.mjs';

const fail = (code) =>
  answer(422, { code, message: 'Inner validation failed', errors: { amount: ['refused'] } });

function routes(state) {
  const listed = ['bsc', 'arbitrum']
    .filter((key) => state[key] !== null)
    .map((key) => NETWORKS[key].ids.whitebit);
  return {
    'POST /api/v4/main-account/balance': { main_balance: state.free, pending_deposit_amount: '0' },
    'GET /api/v4/public/assets': {
      USDT: {
        name: 'Tether US',
        can_withdraw: true,
        can_deposit: true,
        min_withdraw: '10',
        networks: { deposits: ['ERC20', ...listed], withdraws: ['ERC20', ...listed], default: 'ERC20' },
        limits: {
          withdraw: Object.fromEntries(listed.map((id) => [id, { min: '1' }])),
          deposit: {},
        },
        currency_precision: 6,
      },
    },
    'GET /api/v4/public/fee': Object.fromEntries(
      ['bsc', 'arbitrum']
        .filter((key) => state[key] !== null)
        .map((key) => [
          `USDT (${NETWORKS[key].ids.whitebit})`,
          {
            is_depositable: true,
            is_withdrawal: state[key].enabled !== false,
            is_api_withdrawal: state[key].enabled !== false,
            is_api_depositable: true,
            ticker: 'USDT',
            name: 'Tether US',
            providers: [],
            withdraw: {
              max_amount: '0',
              min_amount: '1',
              fixed: state[key].fee ?? '0.8',
              flex: state[key].percent ? { percent: state[key].percent, min_fee: '1', max_fee: '5' } : null,
            },
            deposit: { max_amount: '0', min_amount: '0.01', fixed: null, flex: null },
          },
        ]),
    ),
    'POST /api/v4/main-account/withdraw-pay': (request) => {
      if (state.send) return state.send(request);
      state.history.push(row(request.body, state.idField));
      return { status: 201, text: '[]' };
    },
    // The three ways WhiteBIT may answer (spec version 2, decision 5): `filter` 'applied' (rows carry `unique_id`
    // and the filter applies, the documentation site), 'ignored' (rows carry `uniqueId` and the unknown
    // `unique_id` filter is ignored: every USDT withdrawal row), 'empty' (rows carry `uniqueId` and a filtered read
    // lists no row; a read without the filter lists every row).
    'POST /api/v4/main-account/history': (request) => {
      const filter = request.body.unique_id;
      const mode = state.filter ?? 'applied';
      let records = state.history;
      if (filter && mode === 'applied') records = records.filter((entry) => entry.unique_id === filter);
      if (filter && mode === 'empty') records = [];
      return { limit: 100, offset: 0, records, total: records.length };
    },
  };
}

/** A history row; `idField` names the field that carries the withdrawal's id (`unique_id` by default). */
function row(body, idField = 'unique_id') {
  return {
    address: body.address,
    [idField]: body.uniqueId,
    createdAt: Math.floor(Date.now() / 1000),
    currency: 'Tether US',
    ticker: 'USDT',
    method: 2,
    amount: body.amount,
    description: '',
    memo: '',
    fee: '0.8',
    status: 1,
    network: body.network,
    transactionHash: null,
    transaction_id: 'b1b0c3b4-0000-0000-0000-000000000000',
  };
}

withdrawContract({
  exchange: 'whitebit',
  label: 'WhiteBIT',
  feeMode: 'on_top',
  fee: '0.8',
  percentFee: true,
  modes: [{ name: 'main balance', mode: 'standard', source: 'main', routes }],
  sendRoute: 'POST /api/v4/main-account/withdraw-pay',
  expectRequest(sent, plan, record) {
    assert.deepEqual(
      {
        ticker: sent.ticker,
        amount: sent.amount,
        address: sent.address,
        uniqueId: sent.uniqueId,
        network: sent.network,
      },
      {
        ticker: 'USDT',
        amount: '12.5',
        address: HOT_WALLET,
        uniqueId: record.withdrawalId,
        network: 'BEP20',
      },
    );
  },
  refusal: (code) => () => fail(code),
  refusals: [
    [1, 'WITHDRAW_DISABLED'],
    [2, 'WITHDRAW_REFUSED'],
    [3, 'WITHDRAW_BELOW_MINIMUM'],
    [4, 'WITHDRAW_BELOW_MINIMUM'],
    [5, 'WITHDRAW_EXCEEDS_AVAILABLE'],
    [6, 'WITHDRAW_BELOW_MINIMUM'],
    [7, 'AMOUNT_TOO_PRECISE'],
    [8, 'WITHDRAW_BELOW_MINIMUM'],
    [9, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [20, 'WITHDRAW_EXCEEDS_AVAILABLE'],
  ],
  undocumented: 77,
  statuses: { pending: [1, 2, 6, 10, 15, 17, 5, 26], failed: [4], success: [3, 7], unknown: 21 },
  setStatus(entry, status, { tx }) {
    entry.status = status;
    if (tx !== undefined) entry.transactionHash = tx;
  },
  lostRow: (state, planned) =>
    row({
      address: HOT_WALLET,
      uniqueId: planned.withdrawalId,
      amount: planned.plan.amount,
      network: 'BEP20',
    }),
});

test('WhiteBIT: 403 is a missing permission, a validation answer with code 0 is unknown, status 4 says the amount returns', async () => {
  const denied = await withdrawRig(
    'whitebit',
    routes(freshState({ send: () => answer(403, { code: 0, message: 'forbidden' }) })),
  );
  const refused = (await prepareAndSend(denied)).sent;
  assert.equal(refused.error, 'WITHDRAW_PERMISSION_MISSING', JSON.stringify(refused));
  assert.match(refused.permission, /withdraw-pay/);
  const validation = answer(400, {
    code: 0,
    message: 'Validation failed',
    errors: { uniqueId: ['The unique id has already been taken.'] },
  });
  const taken = await withdrawRig('whitebit', routes(freshState({ send: () => validation })));
  assert.equal((await prepareAndSend(taken)).sent.status, 'unknown');
  const state = freshState();
  const rig = await withdrawRig('whitebit', routes(state));
  const { planned } = await prepareAndSend(rig);
  state.history[0].status = 4;
  const failed = await rig.status(planned.withdrawalId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.fundsReturned, true);
  assert.match(failed.message, /returns to the account balance/);
});

// Spec version 2, decision 5 (the owner's live check on 9c5b37f, 2026-12-12: an arrived withdrawal stayed pending,
// the filtered history read never listed a row with `unique_id`): WhiteBIT's own sources disagree on the name of the
// history's id field. A row is the withdrawal's when `unique_id` or `uniqueId` equals its id; when the filtered read
// lists none, fundkit reads once more without an id filter.
const HISTORY = 'POST /api/v4/main-account/history';

async function sentWith(extra) {
  const state = freshState(extra);
  const rig = await withdrawRig('whitebit', routes(state));
  const { planned, sent } = await prepareAndSend(rig);
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  return { rig, state, planned };
}

test('WhiteBIT history: rows with unique_id and the filter applied are found by the first read, one request', async () => {
  const { rig, state, planned } = await sentWith({ filter: 'applied' });
  state.history[0].status = 1;
  const pending = await rig.status(planned.withdrawalId);
  assert.equal(pending.status, 'pending', JSON.stringify(pending));
  assert.equal(pending.exchangeStatus, '1');
  const reads = rig.sent(...HISTORY.split(' '));
  assert.equal(reads.length, 1);
  assert.equal(reads[0].unique_id, planned.withdrawalId);
});

test('WhiteBIT history: rows with uniqueId and the filter ignored are found by the first read', async () => {
  const { rig, state, planned } = await sentWith({ filter: 'ignored', idField: 'uniqueId' });
  // Another withdrawal's row is in the same unfiltered answer.
  state.history.push({ ...state.history[0], uniqueId: `wd-${'0'.repeat(32)}`, status: 4 });
  state.history[0].status = 6;
  const pending = await rig.status(planned.withdrawalId);
  assert.equal(pending.status, 'pending', JSON.stringify(pending));
  assert.equal(pending.exchangeStatus, '6');
  assert.equal(rig.sent(...HISTORY.split(' ')).length, 1);
});

test('WhiteBIT history: rows with uniqueId and an empty filtered answer are found by the second read, without an id filter', async () => {
  const { rig, state, planned } = await sentWith({ filter: 'empty', idField: 'uniqueId' });
  state.history[0].status = 2;
  const pending = await rig.status(planned.withdrawalId);
  assert.equal(pending.status, 'pending', JSON.stringify(pending));
  assert.equal(pending.exchangeStatus, '2');
  const reads = rig.sent(...HISTORY.split(' '));
  assert.equal(reads.length, 2);
  assert.equal(reads[0].unique_id, planned.withdrawalId);
  const { transactionMethod, ticker, limit, offset } = reads[1];
  assert.deepEqual(
    { transactionMethod, ticker, limit, offset },
    { transactionMethod: 2, ticker: 'USDT', limit: 100, offset: 0 },
  );
  assert.equal(Object.hasOwn(reads[1], 'unique_id'), false);
  for (const read of reads) assert.equal(Object.hasOwn(read, 'uniqueId'), false);
  // A failed status found by the second read: failed, the amount returns.
  state.history[0].status = 4;
  assert.equal((await rig.status(planned.withdrawalId)).status, 'failed');
});

test('WhiteBIT history: neither read lists the id: pending stays pending, unknown stays unknown', async () => {
  const { rig, state, planned } = await sentWith({ filter: 'empty', idField: 'uniqueId' });
  state.history.length = 0;
  const still = await rig.status(planned.withdrawalId);
  assert.equal(still.status, 'pending', JSON.stringify(still));
  assert.equal(rig.sent(...HISTORY.split(' ')).length, 2);
  const record = rig.journal.readWithdrawal(planned.withdrawalId).record;
  assert.match(record.outcome.lastCheck, /lists no withdrawal with uniqueId/);
  const lostState = freshState({ send: lost });
  const lostRig = await withdrawRig('whitebit', routes(lostState));
  const second = await prepareAndSend(lostRig);
  assert.equal(second.sent.status, 'unknown');
  const unknown = await lostRig.status(second.planned.withdrawalId);
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  assert.match(unknown.message, /lists no withdrawal with uniqueId/);
  assert.doesNotMatch(unknown.message, /[Nn]othing was withdrawn/);
});

test('WhiteBIT history: more than one row with the id over both spellings is unknown, in either read', async () => {
  for (const filter of ['ignored', 'empty']) {
    const { rig, state, planned } = await sentWith({ filter, idField: 'uniqueId' });
    state.history.push({ ...state.history[0], uniqueId: undefined, unique_id: planned.withdrawalId });
    const doubled = await rig.status(planned.withdrawalId);
    assert.equal(doubled.status, 'unknown', `${filter}: ${JSON.stringify(doubled)}`);
    assert.match(doubled.message, /2 withdrawals with uniqueId/);
  }
  // One row carrying the id in both fields is one row.
  const { rig, state, planned } = await sentWith({ filter: 'ignored', idField: 'uniqueId' });
  state.history[0].unique_id = planned.withdrawalId;
  assert.equal((await rig.status(planned.withdrawalId)).status, 'pending');
});
