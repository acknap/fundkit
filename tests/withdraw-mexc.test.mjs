// Phase C, step 4g: MEXC withdrawals from the spot account with a withdrawOrderId (parameters in the query string),
// on a real pinned ccxt client with a local transport. MEXC documents no fee mode: the amount is sent unchanged.

import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import test from 'node:test';
import { answer, freshState, HOT_WALLET, withdrawContract } from './withdraw-contract.mjs';
import { prepareAndSend, withdrawRig } from './withdraw-rig.mjs';

const fail = (code) => answer(400, { code, msg: 'refused' });

let ids = 0;
function routes(state) {
  return {
    'GET /api/v3/account': { balances: [{ asset: 'USDT', free: state.free, locked: '0' }] },
    'GET /api/v3/capital/config/getall': [
      {
        coin: 'USDT',
        name: 'Tether',
        networkList: ['bsc', 'arbitrum']
          .filter((key) => state[key] !== null)
          .map((key) => ({
            coin: 'USDT',
            network: key === 'bsc' ? 'BNB Smart Chain(BEP20)' : 'Arbitrum One(ARB)',
            netWork: NETWORKS[key].ids.mexc,
            withdrawEnable: state[key].enabled !== false,
            depositEnable: true,
            withdrawFee: state[key].fee ?? '0.8',
            withdrawMin: '1',
            withdrawMax: '100000',
            withdrawIntegerMultiple: null,
            contract: NETWORKS[key].usdt,
          })),
      },
    ],
    'POST /api/v3/capital/withdraw': (request) => {
      if (state.send) return state.send(request);
      ids += 1;
      state.history.push(row(request.query, `m${ids}`));
      return { id: `m${ids}` };
    },
    'GET /api/v3/capital/withdraw/history': () => state.history,
  };
}

function row(params, id) {
  return {
    id,
    txId: null,
    coin: 'USDT',
    network: params.netWork,
    address: params.address,
    amount: params.amount,
    transferType: 0,
    status: 1,
    transactionFee: '0.8',
    confirmNo: null,
    applyTime: Date.now(),
    remark: '',
    memo: '',
    transHash: '',
    withdrawOrderId: params.withdrawOrderId,
  };
}

withdrawContract({
  exchange: 'mexc',
  label: 'MEXC',
  feeMode: 'unverified',
  fee: '0.8',
  percentFee: false,
  modes: [{ name: 'spot', mode: 'standard', source: 'SPOT', routes }],
  sendRoute: 'POST /api/v3/capital/withdraw',
  expectRequest(sent, plan, record) {
    assert.deepEqual(
      {
        coin: sent.coin,
        address: sent.address,
        amount: sent.amount,
        netWork: sent.netWork,
        withdrawOrderId: sent.withdrawOrderId,
      },
      { coin: 'USDT', address: HOT_WALLET, amount: '12.5', netWork: 'BSC', withdrawOrderId: record.clientId },
    );
  },
  refusal: (code) => () => fail(code),
  refusals: [
    [10101, 'WITHDRAW_EXCEEDS_AVAILABLE'],
    [10096, 'AMOUNT_TOO_PRECISE'],
    [10097, 'WITHDRAW_REFUSED'],
    [10212, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [10265, 'WITHDRAW_DISABLED'],
    [700006, 'WITHDRAW_PERMISSION_MISSING', "this server's IP on the key's IP whitelist"],
    [700007, 'WITHDRAW_PERMISSION_MISSING', 'SPOT_WITHDRAW_WRITE'],
  ],
  undocumented: 157005,
  statuses: { pending: [1, 2, 3, 4, 5, 6, 10], failed: [8, 9], success: [7], unknown: 11 },
  setStatus(entry, status, { tx }) {
    entry.status = status;
    if (tx !== undefined) {
      entry.transHash = tx;
      entry.txId = tx;
    }
  },
  lostRow: (state, planned) =>
    row(
      {
        netWork: planned.plan.network.exchangeChain,
        address: HOT_WALLET,
        amount: planned.plan.amount,
        withdrawOrderId: planned.withdrawalId.slice(3),
      },
      'm900',
    ),
});

test('MEXC: the withdraw parameters go in the query string, not in a JSON body', async () => {
  const rig = await withdrawRig('mexc', routes(freshState()));
  await prepareAndSend(rig, { amount: '12.5' });
  const [request] = rig.requests.filter((entry) => entry.path === '/api/v3/capital/withdraw');
  assert.equal(request.query.address, HOT_WALLET);
  assert.equal(request.query.amount, '12.5');
  assert.equal(request.body, null);
});
