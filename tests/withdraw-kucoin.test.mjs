// Phase C, step 4f: KuCoin withdrawals to the hot wallet with withdrawType=ADDRESS, isInner=false, the chain id,
// feeDeductType=EXTERNAL (the fee on top) and the withdrawal id as `remark`: from the Funding account (MAIN) in a
// Classic account (POST /api/v3/withdrawals), from FUNDING in a unified account (POST /api/ua/v2/asset/withdrawal).
// A lost answer is found by `remark`, else by address, chain, amount and time.

import assert from 'node:assert/strict';
import test from 'node:test';
import { NETWORKS } from '../src/networks.mjs';
import { answer, freshState, HOT_WALLET, lost, withdrawContract } from './withdraw-contract.mjs';
import { prepareAndSend, withdrawRig } from './withdraw-rig.mjs';

const ok = (data) => ({ code: '200000', data });
const fail = (code) => answer(400, { code: String(code), msg: 'refused' });

let ids = 0;
function routesFor(uta) {
  return (state) => {
    const quota = (key) => ({
      currency: 'USDT',
      chain: NETWORKS[key].ids.kucoin,
      isWithdrawEnabled: state[key].enabled !== false,
      withdrawMinSize: '1',
      precision: key === 'bsc' ? 8 : 6,
      ...(uta ? { minWithdrawFee: state[key].fee ?? '0.8' } : { withdrawMinFee: state[key].fee ?? '0.8' }),
      availableAmount: state.free,
    });
    const history = (request) =>
      ok({
        currentPage: 1,
        pageSize: 50,
        totalNum: state.history.length,
        totalPage: 1,
        items: state.history.filter((entry) => !request.query.id || entry.id === request.query.id),
      });
    const send = (request) => {
      if (state.send) return state.send(request);
      ids += 1;
      state.history.push(row(request.body, `kc${ids}`));
      return ok({ withdrawalId: `kc${ids}` });
    };
    return {
      'GET /api/ua/v2/account/mode': ok({ selfAccountMode: uta ? 'UNIFIED' : 'CLASSIC' }),
      'GET /api/v1/accounts': ok([
        { id: '1', currency: 'USDT', type: 'main', balance: state.free, available: state.free, holds: '0' },
      ]),
      'GET /api/ua/v2/account/transfer-quota': ok({ currency: 'USDT', transferable: state.free }),
      'GET /api/v3/currencies/USDT': ok({
        currency: 'USDT',
        chains: ['bsc', 'arbitrum']
          .filter((key) => state[key] !== null)
          .map((key) => ({
            chainName: key === 'bsc' ? 'BEP20' : 'ARBITRUM',
            chainId: NETWORKS[key].ids.kucoin,
            withdrawFeeRate: state[key].percent ?? '0',
            withdrawalMinFee: '0.8',
            isWithdrawEnabled: true,
            contractAddress: NETWORKS[key].usdt.toLowerCase(),
          })),
      }),
      ...(uta
        ? {
            'GET /api/ua/v2/withdrawals/quotas': (request) => {
              const key = Object.keys(NETWORKS).find((k) => NETWORKS[k].ids.kucoin === request.query.chain);
              if (!key || state[key] === null) {
                return answer(400, { code: '900015', msg: 'chain not supported' });
              }
              return ok(quota(key));
            },
            'POST /api/ua/v2/asset/withdrawal': send,
            'GET /api/ua/v2/asset/withdrawal/history': history,
          }
        : {
            'GET /api/v1/withdrawals/quotas': (request) => {
              const key = Object.keys(NETWORKS).find((k) => NETWORKS[k].ids.kucoin === request.query.chain);
              if (!key || state[key] === null) {
                return answer(400, { code: '900015', msg: 'chain not supported' });
              }
              return ok(quota(key));
            },
            'POST /api/v3/withdrawals': send,
            'GET /api/v1/withdrawals': history,
          }),
    };
  };
}

function row(body, id, extra = {}) {
  return {
    id,
    currency: 'USDT',
    chain: body.chain,
    status: 'PROCESSING',
    address: body.toAddress,
    memo: '',
    isInner: false,
    amount: body.amount,
    fee: '0.8',
    walletTxId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    remark: body.remark,
    ...extra,
  };
}

const REFUSALS = [
  [200004, 'WITHDRAW_EXCEEDS_AVAILABLE'],
  [115007, 'WITHDRAW_EXCEEDS_AVAILABLE'],
  [110003, 'WITHDRAW_LIMIT_EXCEEDED'],
  [260210, 'WITHDRAW_DISABLED'],
  [260325, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
  [400006, 'WITHDRAW_PERMISSION_MISSING', "this server's IP on the key's IP whitelist"],
  [400007, 'WITHDRAW_PERMISSION_MISSING', 'Withdrawal'],
];
const UTA_REFUSALS = [
  [331035, 'WITHDRAW_EXCEEDS_AVAILABLE'],
  [331036, 'WITHDRAW_EXCEEDS_AVAILABLE'],
  [331018, 'AMOUNT_TOO_PRECISE'],
  [331008, 'WITHDRAW_DISABLED'],
  [331021, 'WITHDRAW_DISABLED'],
  [331014, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
  [331015, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
  [331020, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
  [331022, 'WITHDRAW_LIMIT_EXCEEDED'],
  [331023, 'WITHDRAW_LIMIT_EXCEEDED'],
  [331024, 'WITHDRAW_LIMIT_EXCEEDED'],
  [331032, 'WITHDRAW_LIMIT_EXCEEDED'],
  [331003, 'WITHDRAW_LOCKED'],
];

const common = {
  exchange: 'kucoin',
  label: 'KuCoin',
  feeMode: 'on_top',
  fee: '0.8',
  percentFee: true,
  refusal: (code) => () => fail(code),
  undocumented: 999999,
  setStatus(entry, status, { tx, reason }) {
    entry.status = status;
    if (tx !== undefined) entry.walletTxId = tx;
    if (reason !== undefined) entry.failureReasonMsg = reason;
  },
  lostRow: (state, planned) =>
    row(
      {
        chain: planned.plan.network.exchangeChain,
        toAddress: HOT_WALLET,
        amount: `${planned.plan.amount}.00000000`,
        remark: planned.withdrawalId,
      },
      'kc900',
    ),
  expectRequest(sent, plan, record) {
    assert.deepEqual(sent, {
      currency: 'USDT',
      toAddress: HOT_WALLET,
      amount: '12.5',
      withdrawType: 'ADDRESS',
      chain: 'bsc',
      isInner: false,
      remark: record.withdrawalId,
      feeDeductType: 'EXTERNAL',
    });
  },
};

withdrawContract({
  ...common,
  modes: [{ name: 'Classic', mode: 'classic', source: 'MAIN', routes: routesFor(false) }],
  sendRoute: 'POST /api/v3/withdrawals',
  refusals: REFUSALS,
  statuses: {
    pending: ['PROCESSING', 'REVIEW', 'WALLET_PROCESSING'],
    failed: ['FAILURE'],
    success: ['SUCCESS'],
    unknown: 'SOMETHING_NEW',
  },
});

withdrawContract({
  ...common,
  modes: [{ name: 'UTA', mode: 'uta', source: 'FUNDING', routes: routesFor(true) }],
  sendRoute: 'POST /api/ua/v2/asset/withdrawal',
  refusals: [...REFUSALS, ...UTA_REFUSALS],
  statuses: {
    pending: ['PROCESSING', 'WAIT_RISK_MGT', 'WAIT_TRM_MGT', 'ROLLBACKING', 'PRE_SUCCESS'],
    failed: ['FAILURE', 'RISK_MGT_REJECTED', 'TRM_MGT_REJECTED', 'ROLLBACK'],
    success: ['SUCCESS'],
    unknown: 'SOMETHING_NEW',
  },
});

test('KuCoin: without a remark match, a row is matched by address, chain, amount and time, unless another open withdrawal may own it', async () => {
  const state = freshState({ send: lost });
  const rig = await withdrawRig('kucoin', routesFor(false)(state));
  const first = await prepareAndSend(rig);
  const match = row({ chain: 'bsc', toAddress: HOT_WALLET, amount: '10.00000000', remark: '' }, 'kc950');
  state.history.push(match);
  const found = await rig.status(first.planned.withdrawalId);
  assert.equal(found.status, 'pending', JSON.stringify(found));
  assert.equal(found.exchangeId, 'kc950');
  // A second lost withdrawal of the same amount: the claimed row is no candidate, and a new row may be either's.
  const second = await prepareAndSend(rig);
  const third = await prepareAndSend(rig);
  state.history.push(row({ chain: 'bsc', toAddress: HOT_WALLET, amount: '10', remark: '' }, 'kc951'));
  const rivalled = await rig.status(second.planned.withdrawalId);
  assert.equal(rivalled.status, 'unknown', JSON.stringify(rivalled));
  assert.match(rivalled.message, /another open withdrawal/);
  assert.equal(third.sent.status, 'unknown');
  // A remark that names another withdrawal is not this one's row.
  state.history.push(row({ chain: 'bsc', toAddress: HOT_WALLET, amount: '10', remark: 'wd-other' }, 'kc952'));
  assert.equal((await rig.status(third.planned.withdrawalId)).status, 'unknown');
});

test('KuCoin: a percentage fee in the currency chains holds WITHDRAW_FEE_UNREADABLE', async () => {
  const rig = await withdrawRig(
    'kucoin',
    routesFor(false)(freshState({ bsc: { percent: '0.001' }, arbitrum: { percent: '0.001' } })),
  );
  assert.equal((await rig.prepare()).error, 'WITHDRAW_FEE_UNREADABLE');
});
