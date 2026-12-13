// Phase C, step 4e: Bitget withdrawals on chain (transferType=on_chain) with a clientOid: from spot in the Classic
// account (v2), from the funding account in the unified trading account (v3, accountType=funding). Bitget takes the
// fee from the size (the owner's live check, 2026-12-12: 5 debited, 4.99 arrived), so the fee mode is deducted
// (follow-up spec v1, decision 5): fundkit sends amount + fee.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { NETWORKS } from '../src/networks.mjs';
import { inspectWithdrawal } from '../src/withdrawals/record.mjs';
import { answer, freshState, HOT_WALLET, TX, withdrawContract } from './withdraw-contract.mjs';
import { fakeChain, prepareAndSend, receiptPaying, withdrawRig } from './withdraw-rig.mjs';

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
            minWithdrawAmount: state[key].min ?? '1',
            contractAddress: NETWORKS[key].usdt.toLowerCase(),
            withdrawStep: '0',
            withdrawMinScale: state[key].scale ?? (key === 'bsc' ? '8' : '6'),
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
  feeMode: 'deducted',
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

  test(`Bitget ${name}: the exact request (on_chain, chain, size amount + fee, clientOid${uta ? ', accountType=funding' : ''})`, async () => {
    const rig = await withdrawRig('bitget', routesFor(uta)(freshState()));
    const { planned, sent } = await prepareAndSend(rig, { amount: '12.5' });
    assert.equal(sent.status, 'pending', JSON.stringify(sent));
    const [request] = rig.sent('POST', send);
    assert.deepEqual(request, {
      coin: 'USDT',
      transferType: 'on_chain',
      address: HOT_WALLET,
      chain: 'BEP20',
      size: '13.3',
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

// Follow-up spec v1, decision 5: Bitget's fee mode is deducted, as Binance's and MEXC's (Phase C spec v2).
test('Bitget deducted fee: the plan reports deducted and debit amount + fee; withdraw_confirm sends amount + fee', async () => {
  for (const uta of [false, true]) {
    const rig = await withdrawRig('bitget', routesFor(uta)(freshState()));
    const { planned, sent } = await prepareAndSend(rig, { amount: '12.5' });
    assert.deepEqual(
      [planned.plan.feeMode, planned.plan.fee, planned.plan.debit],
      ['deducted', '0.8', '13.3'],
    );
    assert.match(planned.plan.feeModeText, /takes the fee from the amount sent/);
    assert.equal(sent.status, 'pending', JSON.stringify(sent));
    assert.equal(sent.feeMode, 'deducted');
    const requests = rig.sent('POST', uta ? '/api/v3/account/withdrawal' : '/api/v2/spot/wallet/withdrawal');
    assert.deepEqual(
      requests.map((request) => request.size),
      ['13.3'],
    );
  }
});

test('Bitget deducted fee: the minimum and the precision are decided on amount + fee', async () => {
  const rig = await withdrawRig('bitget', routesFor(false)(freshState({ arbitrum: { fee: '0.25' } })));
  // The minimum is 1: 0.8 + 0.25 = 1.05 is sent, planned; 0.7 + 0.25 = 0.95 is below it, held.
  const reaches = await rig.prepare({ amount: '0.8', network: 'arbitrum' });
  assert.equal(reaches.status, 'planned', JSON.stringify(reaches));
  assert.equal(reaches.plan.debit, '1.05');
  const below = await rig.prepare({ amount: '0.7', network: 'arbitrum' });
  assert.equal(below.error, 'WITHDRAW_BELOW_MINIMUM', JSON.stringify(below));
  assert.match(below.message, /0\.95 USDT/);
  // withdrawMinScale 2: 1.1 + 0.005 = 1.105 is sent, held; 1.005 + 0.005 = 1.01, planned.
  const places = await withdrawRig(
    'bitget',
    routesFor(false)(freshState({ arbitrum: { fee: '0.005', scale: '2' } })),
  );
  const held = await places.prepare({ amount: '1.1', network: 'arbitrum' });
  assert.equal(held.error, 'AMOUNT_TOO_PRECISE', JSON.stringify(held));
  assert.match(held.message, /1\.105/);
  const planned = await places.prepare({ amount: '1.005', network: 'arbitrum' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  assert.equal(planned.plan.debit, '1.01');
  assert.equal(
    [rig, places].reduce((n, r) => n + r.sent('POST', '/api/v2/spot/wallet/withdrawal').length, 0),
    0,
  );
});

test('Bitget deducted fee: a fresh fee above or below the plan at confirm is WITHDRAW_FEE_CHANGED, nothing sent', async () => {
  for (const fresh of ['0.9', '0.7']) {
    const state = freshState();
    const rig = await withdrawRig('bitget', routesFor(false)(state));
    const planned = await rig.prepare({ amount: '12.5' });
    assert.equal(planned.status, 'planned', JSON.stringify(planned));
    state.bsc.fee = fresh;
    rig.routes['GET /api/v2/spot/public/coins'] = routesFor(false)(state)['GET /api/v2/spot/public/coins'];
    const held = await rig.confirm(planned.withdrawalId);
    assert.equal(held.error, 'WITHDRAW_FEE_CHANGED', `${fresh}: ${JSON.stringify(held)}`);
    assert.equal(held.nothingWithdrawn, true);
    assert.equal(rig.sent('POST', '/api/v2/spot/wallet/withdrawal').length, 0);
  }
});

test('Bitget: a record fee of "-0.01" is reported as "0.01"', async () => {
  for (const uta of [false, true]) {
    const state = freshState({ arbitrum: { fee: '0.01' } });
    const rig = await withdrawRig('bitget', routesFor(uta)(state));
    const { planned } = await prepareAndSend(rig, { amount: '5', network: 'arbitrum' });
    Object.assign(state.history[0], { status: 'success', fee: '-0.01' });
    setHash(state.history[0], TX);
    rig.chain = fakeChain({
      receipts: { [TX]: receiptPaying({ token: NETWORKS.arbitrum.usdt, to: HOT_WALLET, value: 5_000_000n }) },
    });
    const arrived = await rig.status(planned.withdrawalId);
    assert.equal(arrived.status, 'arrived', JSON.stringify(arrived));
    assert.equal(arrived.exchangeFee, '0.01');
    assert.doesNotMatch(arrived.message, /-0\.01/);
    assert.equal(rig.journal.readWithdrawal(planned.withdrawalId).record.outcome.fee, '0.01');
  }
});

test('Bitget: a plan journaled by 283d137 (fee mode unverified) stays intact and is confirmed by its own mode', async () => {
  const old = JSON.parse(
    fs.readFileSync(new URL('./withdrawals-283d137.json', import.meta.url), 'utf8'),
  ).bitget;
  assert.equal(old.plan.feeMode, 'unverified');
  const rig = await withdrawRig('bitget', routesFor(false)(freshState()));
  rig.journal.saveWithdrawal(old);
  const info = inspectWithdrawal(rig.journal.readWithdrawal(old.withdrawalId));
  assert.equal(info.trusted, true, JSON.stringify(info.damage));
  const sent = await rig.confirm(old.withdrawalId, { now: () => Date.parse('2026-12-12T10:05:00.000Z') });
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  assert.equal(sent.feeMode, 'unverified');
  const requests = rig.sent('POST', '/api/v2/spot/wallet/withdrawal');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].size, '12.5');
  const record = rig.journal.readWithdrawal(old.withdrawalId).record;
  assert.equal(record.plan.feeMode, 'unverified');
  assert.equal(record.plan.hash, old.plan.hash);
  assert.equal((await rig.status(old.withdrawalId)).feeMode, 'unverified');
});
