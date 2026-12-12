// Phase C, step 4e: Bitget withdrawals on chain (transferType=on_chain) with a clientOid: from spot in the Classic
// account (v2), from the funding account in the unified trading account (v3, accountType=funding). Bitget
// documents no fee mode: the size is sent unchanged and the fee mode is unverified.

import assert from 'node:assert/strict';
import test from 'node:test';
import { NETWORKS } from '../src/networks.mjs';
import { answer, freshState, HOT_WALLET, withdrawContract } from './withdraw-contract.mjs';
import { prepareAndSend, withdrawRig } from './withdraw-rig.mjs';

const ok = (data) => ({ code: '00000', msg: 'success', requestTime: Date.now(), data });
const fail = (code) =>
  answer(400, { code: String(code), msg: 'refused', requestTime: Date.now(), data: null });
const CLASSIC = fail('25245');

let ids = 0;
function routesFor(uta) {
  return (state) => ({
    'GET /api/v3/account/settings': uta ? ok({ uid: '1', accountMode: 'unified' }) : CLASSIC,
    'GET /api/v2/spot/account/assets': ok([
      { coin: 'USDT', available: state.free, frozen: '0', locked: '0' },
    ]),
    'GET /api/v3/account/funding-assets': ok([{ coin: 'USDT', balance: state.free, available: state.free }]),
    'GET /api/v2/spot/public/coins': ok([
      {
        coin: 'USDT',
        chains: ['bsc', 'arbitrum']
          .filter((key) => state[key] !== null)
          .map((key) => ({
            chain: NETWORKS[key].ids.bitget,
            needTag: 'false',
            withdrawable: state[key].enabled === false ? 'false' : 'true',
            rechargeable: 'true',
            withdrawFee: state[key].fee ?? '0.8',
            extraWithdrawFee: state[key].percent ?? '0',
            minWithdrawAmount: '1',
            contractAddress: NETWORKS[key].usdt.toLowerCase(),
            withdrawStep: '0',
            withdrawMinScale: key === 'bsc' ? '8' : '6',
          })),
      },
    ]),
    [`POST ${uta ? '/api/v3/account/withdrawal' : '/api/v2/spot/wallet/withdrawal'}`]: (request) => {
      if (state.send) return state.send(request);
      ids += 1;
      state.history.push(row(request.body, String(ids)));
      return ok({ orderId: String(ids), clientOid: request.body.clientOid });
    },
    [`GET ${uta ? '/api/v3/account/withdrawal-records' : '/api/v2/spot/wallet/withdrawal-records'}`]: (
      request,
    ) =>
      ok(
        state.history.filter(
          (entry) =>
            (!request.query.clientOid || entry.clientOid === request.query.clientOid) &&
            (!request.query.orderId || entry.orderId === request.query.orderId),
        ),
      ),
  });
}

function row(body, orderId) {
  return {
    orderId,
    tradeId: '',
    recordId: '',
    coin: 'USDT',
    clientOid: body.clientOid,
    type: 'withdraw',
    dest: 'on_chain',
    size: body.size,
    fee: '0.8',
    status: 'pending',
    toAddress: body.address,
    chain: body.chain,
    cTime: String(Date.now()),
    createdTime: String(Date.now()),
  };
}

const setHash = (entry, tx) => {
  entry.tradeId = tx;
  entry.recordId = tx;
};

withdrawContract({
  exchange: 'bitget',
  label: 'Bitget',
  feeMode: 'unverified',
  fee: '0.8',
  percentFee: true,
  modes: [
    { name: 'Classic', mode: 'classic', source: 'spot', routes: routesFor(false) },
    {
      name: 'UTA',
      mode: 'uta',
      source: 'funding',
      routes: routesFor(true),
      sendRoute: 'POST /api/v3/account/withdrawal',
    },
  ],
  sendRoute: 'POST /api/v2/spot/wallet/withdrawal',
  // The exact request and the refusals of each mode are checked below.
  expectRequest() {},
  refusal: (code) => () => fail(code),
  refusals: [],
  undocumented: 49999,
  statuses: { pending: ['pending'], failed: ['fail'], success: ['success'], unknown: 'unknown_state' },
  setStatus(entry, status, { tx }) {
    entry.status = status;
    if (tx !== undefined) setHash(entry, tx);
  },
  lostRow: (state, planned) =>
    row(
      {
        clientOid: planned.withdrawalId.slice(3),
        size: planned.plan.amount,
        address: HOT_WALLET,
        chain: planned.plan.network.exchangeChain,
      },
      '901',
    ),
});

const REFUSALS = [
  [43012, 'WITHDRAW_EXCEEDS_AVAILABLE'],
  [45002, 'WITHDRAW_EXCEEDS_AVAILABLE'],
  [43114, 'WITHDRAW_BELOW_MINIMUM'],
  [43112, 'WITHDRAW_BELOW_MINIMUM'],
  [43125, 'AMOUNT_TOO_PRECISE'],
  [43124, 'AMOUNT_TOO_PRECISE'],
  [42015, 'WITHDRAW_DISABLED'],
  [43126, 'WITHDRAW_DISABLED'],
  [70208, 'WITHDRAW_DISABLED'],
  [11000, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
  [47003, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
  [70217, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
  [40938, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
  [40014, 'WITHDRAW_PERMISSION_MISSING'],
  [40018, 'WITHDRAW_PERMISSION_MISSING'],
  [40038, 'WITHDRAW_PERMISSION_MISSING'],
  [22010, 'WITHDRAW_PERMISSION_MISSING'],
  [13212, 'WITHDRAW_LIMIT_EXCEEDED'],
  [70213, 'WITHDRAW_LIMIT_EXCEEDED'],
  [70219, 'WITHDRAW_LIMIT_EXCEEDED'],
  [40052, 'WITHDRAW_LOCKED'],
];

for (const uta of [false, true]) {
  const send = uta ? '/api/v3/account/withdrawal' : '/api/v2/spot/wallet/withdrawal';
  const name = uta ? 'UTA' : 'Classic';

  test(`Bitget ${name}: the exact request (on_chain, chain, size unchanged, clientOid${uta ? ', accountType=funding' : ''})`, async () => {
    const rig = await withdrawRig('bitget', routesFor(uta)(freshState()));
    const { planned, sent } = await prepareAndSend(rig, { amount: '12.5' });
    assert.equal(sent.status, 'pending', JSON.stringify(sent));
    const [request] = rig.sent('POST', send);
    assert.deepEqual(request, {
      coin: 'USDT',
      transferType: 'on_chain',
      address: HOT_WALLET,
      chain: 'BEP20',
      size: '12.5',
      clientOid: planned.withdrawalId.slice(3),
      ...(uta ? { accountType: 'funding' } : {}),
    });
  });

  test(`Bitget ${name}: each documented refusal; the permission names the mode's withdrawal permission`, async () => {
    for (const [code, error] of REFUSALS) {
      const rig = await withdrawRig('bitget', routesFor(uta)(freshState({ send: () => fail(code) })));
      const { sent } = await prepareAndSend(rig);
      assert.equal(sent.status, 'refused', `${code} ${JSON.stringify(sent)}`);
      assert.equal(sent.error, error, String(code));
      assert.match(sent.message, /Nothing was withdrawn/);
      if (code === 40014) assert.equal(sent.permission, uta ? 'UTA withdrawal' : 'Withdraw');
    }
  });
}
