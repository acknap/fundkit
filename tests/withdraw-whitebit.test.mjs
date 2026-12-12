// Phase C, step 4h: WhiteBIT withdrawals from the main balance through /withdraw-pay (the fee on top) with the
// withdrawal id as uniqueId and the network named, on a real pinned ccxt client with a local transport.

import assert from 'node:assert/strict';
import test from 'node:test';
import { NETWORKS } from '../src/networks.mjs';
import { answer, freshState, HOT_WALLET, withdrawContract } from './withdraw-contract.mjs';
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
      state.history.push(row(request.body));
      return { status: 201, text: '[]' };
    },
    'POST /api/v4/main-account/history': (request) => {
      const records = state.history.filter(
        (entry) => !request.body.unique_id || entry.unique_id === request.body.unique_id,
      );
      return { limit: 100, offset: 0, records, total: records.length };
    },
  };
}

function row(body) {
  return {
    address: body.address,
    unique_id: body.uniqueId,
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
