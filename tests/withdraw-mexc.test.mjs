// Phase C, step 4g: MEXC withdrawals from the spot account with a withdrawOrderId (parameters in the query string),
// on a real pinned ccxt client with a local transport. MEXC takes the fee from the amount sent (observed live on
// 2026-12-12): fundkit sends amount + fee (fee mode deducted, spec version 2).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { NETWORKS } from '../src/networks.mjs';
import test from 'node:test';
import { inspectWithdrawal } from '../src/withdrawals/record.mjs';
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
          }))
          .map((entry, index) =>
            multiple(entry, state[['bsc', 'arbitrum'].filter((key) => state[key] !== null)[index]]),
          ),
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

/** The network row with `withdrawIntegerMultiple` as the state names it (`multiple`; ABSENT leaves it out). */
const ABSENT = Symbol('absent');
function multiple(entry, network) {
  if (!Object.hasOwn(network, 'multiple')) return entry;
  const shaped = { ...entry, withdrawIntegerMultiple: network.multiple };
  if (network.multiple === ABSENT) delete shaped.withdrawIntegerMultiple;
  return shaped;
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
  feeMode: 'deducted',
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
      { coin: 'USDT', address: HOT_WALLET, amount: '13.3', netWork: 'BSC', withdrawOrderId: record.clientId },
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
  assert.equal(request.query.amount, '13.3');
  assert.equal(request.body, null);
});

// Repair round 1 (owner live check on aa87c83, 2026-12-12): MEXC's withdrawIntegerMultiple is a count of decimal
// places, observed live as the JSON strings "18" on BSC and "6" on Arbitrum One (the token's decimals there), not an
// amount step. The amount keeps at most that many decimal places and at most the token's decimals.
const OBSERVED = { bsc: { multiple: '18' }, arbitrum: { multiple: '6' } };

test('MEXC: withdrawIntegerMultiple as observed live (18 on BSC, 6 on Arbitrum) plans amount 1 on either network', async () => {
  const rig = await withdrawRig('mexc', routes(freshState(OBSERVED)));
  const bsc = await rig.prepare({ amount: '1' });
  assert.equal(bsc.status, 'planned', JSON.stringify(bsc));
  assert.deepEqual([bsc.plan.network.key, bsc.plan.precision], ['bsc', 18]);
  const arbitrum = await rig.prepare({ amount: '1', network: 'arbitrum' });
  assert.equal(arbitrum.status, 'planned', JSON.stringify(arbitrum));
  assert.deepEqual([arbitrum.plan.network.key, arbitrum.plan.precision], ['arbitrum', 6]);
  const six = await rig.prepare({ amount: '1.000001', network: 'arbitrum' });
  assert.equal(six.status, 'planned', JSON.stringify(six));
  const { sent } = await prepareAndSend(rig, { amount: '1', network: 'arbitrum' });
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  const [request] = rig.sent('POST', '/api/v3/capital/withdraw');
  // The fee (0.8) is taken from the amount sent: amount + fee is sent so that 1 arrives.
  assert.deepEqual([request.amount, request.netWork], ['1.8', NETWORKS.arbitrum.ids.mexc]);
});

test('MEXC: more decimal places than withdrawIntegerMultiple allows is AMOUNT_TOO_PRECISE, naming decimal places', async () => {
  const rig = await withdrawRig('mexc', routes(freshState(OBSERVED)));
  const held = await rig.prepare({ amount: '1.0000001', network: 'arbitrum' });
  assert.equal(held.error, 'AMOUNT_TOO_PRECISE', JSON.stringify(held));
  assert.match(held.message, /more than the 6 decimals MEXC accepts/);
  assert.doesNotMatch(held.message, /multiple/);
  assert.match(held.message, /Nothing was withdrawn/);
  // A count below the token's decimals limits the amount to that many places.
  const two = await withdrawRig('mexc', routes(freshState({ arbitrum: { multiple: '2' } })));
  const tooFine = await two.prepare({ amount: '1.001', network: 'arbitrum' });
  assert.equal(tooFine.error, 'AMOUNT_TOO_PRECISE', JSON.stringify(tooFine));
  assert.match(tooFine.message, /more than the 2 decimals MEXC accepts/);
  const fine = await two.prepare({ amount: '1.01', network: 'arbitrum' });
  assert.equal(fine.status, 'planned', JSON.stringify(fine));
  assert.equal(fine.plan.precision, 2);
  assert.equal(
    rig.sent('POST', '/api/v3/capital/withdraw').length + two.sent('POST', '/api/v3/capital/withdraw').length,
    0,
  );
});

test('MEXC: withdrawIntegerMultiple absent or null: only the token decimals apply', async () => {
  for (const value of [ABSENT, null]) {
    const rig = await withdrawRig('mexc', routes(freshState({ arbitrum: { multiple: value } })));
    const planned = await rig.prepare({ amount: '1.000001', network: 'arbitrum' });
    assert.equal(planned.status, 'planned', JSON.stringify(planned));
    assert.equal(planned.plan.precision, 6);
    const held = await rig.prepare({ amount: '1.0000001', network: 'arbitrum' });
    assert.equal(held.error, 'AMOUNT_TOO_PRECISE', JSON.stringify(held));
  }
});

test('MEXC: a malformed withdrawIntegerMultiple is WITHDRAW_CONFIG_UNREADABLE; nothing is sent', async () => {
  for (const value of [6, '6.5', '-1', '', '1e1', ' 6', true]) {
    const rig = await withdrawRig('mexc', routes(freshState({ arbitrum: { multiple: value } })));
    const held = await rig.prepare({ amount: '1', network: 'arbitrum' });
    assert.equal(
      held.error,
      'WITHDRAW_CONFIG_UNREADABLE',
      `${JSON.stringify(value)}: ${JSON.stringify(held)}`,
    );
    assert.match(held.message, /withdrawIntegerMultiple/);
    assert.match(held.message, /Nothing was withdrawn/);
    assert.equal(rig.sent('POST', '/api/v3/capital/withdraw').length, 0);
  }
});

// Spec version 2, decisions 3, 6 and 7 (the owner's live check, 2026-12-12: 6 requested, 6 debited, 5.95 arrived on
// Arbitrum One; 1 requested, 1 debited, 0.99 arrived on BSC): MEXC takes the fee from the amount sent, so fundkit
// sends amount + fee; the minimum and the decimal places are decided on that figure; any fee change after the card
// holds.
test('MEXC deducted fee: the minimum and the decimal places are decided on amount + fee', async () => {
  const rig = await withdrawRig('mexc', routes(freshState({ arbitrum: { multiple: '2', fee: '0.25' } })));
  // The minimum is 1: 0.8 + 0.25 = 1.05 is sent, planned; 0.7 + 0.25 = 0.95 is below it, held.
  const reaches = await rig.prepare({ amount: '0.8', network: 'arbitrum' });
  assert.equal(reaches.status, 'planned', JSON.stringify(reaches));
  assert.deepEqual([reaches.plan.feeMode, reaches.plan.debit], ['deducted', '1.05']);
  const below = await rig.prepare({ amount: '0.7', network: 'arbitrum' });
  assert.equal(below.error, 'WITHDRAW_BELOW_MINIMUM', JSON.stringify(below));
  assert.match(below.message, /0\.7 USDT/);
  assert.match(below.message, /0\.95 USDT/);
  // Two decimal places: 1.005 has three, but 1.005 + 0.25 = 1.255 is sent: held. 1.1 + 0.25 = 1.35: planned.
  const places = await withdrawRig('mexc', routes(freshState({ arbitrum: { multiple: '2', fee: '0.005' } })));
  const held = await places.prepare({ amount: '1.1', network: 'arbitrum' });
  assert.equal(held.error, 'AMOUNT_TOO_PRECISE', JSON.stringify(held));
  assert.match(held.message, /1\.105/);
  assert.match(held.message, /more than the 2 decimals MEXC accepts/);
  const sent = await places.prepare({ amount: '1.005', network: 'arbitrum' });
  assert.equal(sent.status, 'planned', JSON.stringify(sent));
  assert.equal(sent.plan.debit, '1.01');
  // The amount itself keeps at most the token's decimals (6 on Arbitrum One).
  const token = await withdrawRig('mexc', routes(freshState({ arbitrum: { fee: '0.0000005' } })));
  const tooFine = await token.prepare({ amount: '1.0000005', network: 'arbitrum' });
  assert.equal(tooFine.error, 'AMOUNT_TOO_PRECISE', JSON.stringify(tooFine));
  assert.equal(
    [rig, places, token].reduce((n, r) => n + r.sent('POST', '/api/v3/capital/withdraw').length, 0),
    0,
  );
});

test('MEXC deducted fee: a fresh fee above or below the plan holds with nothing sent; an equal fee sends', async () => {
  for (const fresh of ['0.9', '0.7']) {
    const state = freshState();
    const rig = await withdrawRig('mexc', routes(state));
    const planned = await rig.prepare({ amount: '12.5' });
    assert.equal(planned.status, 'planned', JSON.stringify(planned));
    state.bsc.fee = fresh;
    rig.routes['GET /api/v3/capital/config/getall'] = routes(state)['GET /api/v3/capital/config/getall'];
    const held = await rig.confirm(planned.withdrawalId);
    assert.equal(held.error, 'WITHDRAW_FEE_CHANGED', `${fresh}: ${JSON.stringify(held)}`);
    assert.equal(held.nothingWithdrawn, true);
    assert.equal(rig.sent('POST', '/api/v3/capital/withdraw').length, 0);
    assert.equal(rig.journal.readWithdrawal(planned.withdrawalId).record.state, 'held');
  }
  const rig = await withdrawRig('mexc', routes(freshState()));
  const { sent } = await prepareAndSend(rig, { amount: '12.5' });
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  assert.equal(rig.sent('POST', '/api/v3/capital/withdraw')[0].amount, '13.3');
});

test('MEXC: a record journaled by 9c5b37f (fee mode unverified) stays intact and sends the amount unchanged', async () => {
  const old = JSON.parse(
    fs.readFileSync(new URL('./withdrawals-9c5b37f.json', import.meta.url), 'utf8'),
  ).mexc;
  const rig = await withdrawRig('mexc', routes(freshState()));
  rig.journal.saveWithdrawal(old);
  const info = inspectWithdrawal(rig.journal.readWithdrawal(old.withdrawalId));
  assert.equal(info.trusted, true, JSON.stringify(info.damage));
  const sent = await rig.confirm(old.withdrawalId, { now: () => Date.parse('2026-12-12T10:05:00.000Z') });
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  const requests = rig.sent('POST', '/api/v3/capital/withdraw');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].amount, '12.5');
});
