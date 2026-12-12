// Phase C, step 4b: Bybit withdrawals from the Funding account (FUND) with forceChain=1 and feeType=0 (the amount
// is what arrives), in a unified trading account; a lost answer is found again by address, chain, amount and
// time, and a row that another open withdrawal may own is not evidence.

import assert from 'node:assert/strict';
import test from 'node:test';
import { NETWORKS } from '../src/networks.mjs';
import { answer, freshState, HOT_WALLET, lost, withdrawContract } from './withdraw-contract.mjs';
import { prepareAndSend, withdrawRig } from './withdraw-rig.mjs';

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
      ok({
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
