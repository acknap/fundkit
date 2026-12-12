// Phase C, step 4a: Binance withdrawals from the Spot wallet (MAIN, walletType 0) to the hot wallet, on a real
// pinned ccxt client with a local transport: the configuration read, the network choice, the holds, the exact
// request, the refusals, the unknown answers, the statuses and the lookup by withdrawOrderId.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { NETWORKS } from '../src/networks.mjs';
import { inspectWithdrawal } from '../src/withdrawals/record.mjs';
import {
  answer,
  fakeChain,
  HOT_WALLET,
  lost,
  prepareAndSend,
  receiptPaying,
  TX,
  withdrawRig,
} from './withdraw-rig.mjs';

const CLASSIC = answer(400, { code: -21001, msg: 'Request ID is not a Portfolio Margin Account.' });

function networkRow(network, extra = {}) {
  return {
    network: network.ids.binance,
    coin: 'USDT',
    contractAddress: network.usdt,
    withdrawEnable: true,
    withdrawFee: network.key === 'bsc' ? '0' : '0.1',
    withdrawMin: '10',
    withdrawMax: '9999999',
    withdrawIntegerMultiple: '0.00000001',
    withdrawTag: false,
    depositEnable: true,
    ...extra,
  };
}

function routes({ bsc = {}, arbitrum = {}, free = '100', history = [] } = {}) {
  return {
    'GET /sapi/v1/portfolio/account': CLASSIC,
    'POST /sapi/v3/asset/getUserAsset': [{ asset: 'USDT', free, locked: '0' }],
    'GET /sapi/v1/capital/config/getall': () => [
      {
        coin: 'USDT',
        networkList: [
          ...(bsc === null ? [] : [networkRow(NETWORKS.bsc, bsc)]),
          ...(arbitrum === null ? [] : [networkRow(NETWORKS.arbitrum, arbitrum)]),
        ],
      },
    ],
    'POST /sapi/v1/capital/withdraw/apply': (request) => {
      const params = { ...request.query, ...(request.body ?? {}) };
      history.push({
        id: `b${history.length + 1}`,
        amount: params.amount,
        transactionFee: '0.1',
        coin: 'USDT',
        status: 4,
        address: params.address,
        txId: '',
        applyTime: '2026-12-12 10:00:00',
        network: params.network,
        transferType: 0,
        withdrawOrderId: params.withdrawOrderId,
        info: '',
      });
      return { id: `b${history.length}` };
    },
    'GET /sapi/v1/capital/withdraw/history': (request) =>
      history.filter(
        (row) => !request.query.withdrawOrderId || row.withdrawOrderId === request.query.withdrawOrderId,
      ),
  };
}

test('plan: BSC first, the configuration as read, the deducted fee mode (debit amount + fee) and the Spot (MAIN) source', async () => {
  const rig = await withdrawRig('binance', routes({ bsc: { withdrawFee: '0.8' } }));
  const planned = await rig.prepare({ amount: '10' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  const { plan } = planned;
  assert.deepEqual(
    [plan.mode, plan.sourceAccount, plan.sourceAccountLabel, plan.network.key, plan.network.exchangeChain],
    ['classic', 'MAIN', 'Spot', 'bsc', 'BSC'],
  );
  assert.deepEqual(
    [plan.fee, plan.feeMode, plan.debit, plan.minimum.value, plan.precision],
    ['0.8', 'deducted', '10.8', '10', 8],
  );
  assert.match(plan.feeModeText, /takes the fee from the amount sent/);
  assert.match(plan.feeModeText, /observed live on 2026-12-12/);
  assert.match(plan.feeModeText, /sends the amount plus the fee/);
  assert.equal(plan.available.amount, '100');
  assert.equal(plan.hotWallet, HOT_WALLET);
  assert.equal(rig.sent('POST', '/sapi/v1/capital/withdraw/apply').length, 0);
  assert.equal(rig.journal.readWithdrawal(plan.withdrawalId).record.state, 'prepared');
});

test('network choice: disabled or unlisted BSC skips to Arbitrum; none enabled; a named disabled network', async () => {
  const disabled = await withdrawRig('binance', routes({ bsc: { withdrawEnable: false } }));
  assert.equal((await disabled.prepare()).plan.network.key, 'arbitrum');
  const unlisted = await withdrawRig('binance', routes({ bsc: null }));
  assert.equal((await unlisted.prepare()).plan.network.key, 'arbitrum');
  const none = await withdrawRig(
    'binance',
    routes({ bsc: { withdrawEnable: false }, arbitrum: { withdrawEnable: false } }),
  );
  assert.equal((await none.prepare()).error, 'NO_NETWORK_ENABLED');
  const named = await disabled.prepare({ network: 'bsc' });
  assert.equal(named.error, 'WITHDRAW_DISABLED');
  assert.match(named.message, /Nothing was withdrawn/);
  assert.equal((await disabled.prepare({ network: 'solana' })).error, 'NETWORK_UNSUPPORTED');
  assert.equal((await unlisted.prepare({ network: 'bsc' })).error, 'NETWORK_NOT_LISTED');
});

test('holds: unreadable flag or fee, below minimum, above available (amount + fee), too precise', async () => {
  const flag = await withdrawRig('binance', routes({ bsc: { withdrawEnable: 'true' } }));
  assert.equal((await flag.prepare()).error, 'WITHDRAW_CONFIG_UNREADABLE');
  const fee = await withdrawRig('binance', routes({ bsc: { withdrawFee: 0.1 } }));
  assert.equal((await fee.prepare()).error, 'WITHDRAW_FEE_UNREADABLE');
  const rig = await withdrawRig('binance', routes({ free: '10.05' }));
  assert.equal((await rig.prepare({ amount: '9.99' })).error, 'WITHDRAW_BELOW_MINIMUM');
  const over = await rig.prepare({ amount: '10', network: 'arbitrum' });
  assert.equal(over.error, 'WITHDRAW_EXCEEDS_AVAILABLE', JSON.stringify(over));
  assert.equal((await rig.prepare({ amount: '10.000000001' })).error, 'AMOUNT_TOO_PRECISE');
  const step = await withdrawRig('binance', routes({ bsc: { withdrawIntegerMultiple: '0.01' } }));
  assert.equal((await step.prepare({ amount: '10.001' })).error, 'AMOUNT_TOO_PRECISE');
  assert.equal((await rig.prepare({ amount: 'max' })).error, 'AMOUNT_INVALID');
  assert.equal((await rig.prepare({ amount: '0' })).error, 'AMOUNT_NOT_POSITIVE');
});

test('send: the exact request (hot wallet, network, amount + fee, withdrawOrderId, walletType 0), then pending', async () => {
  const rig = await withdrawRig('binance', routes({ bsc: { withdrawFee: '0.8' } }));
  const { planned, sent } = await prepareAndSend(rig, { amount: '12.5' });
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  assert.equal(sent.exchangeId, 'b1');
  assert.equal(planned.plan.debit, '13.3');
  const [request] = rig.sent('POST', '/sapi/v1/capital/withdraw/apply');
  assert.deepEqual(
    {
      coin: request.coin,
      address: request.address,
      amount: request.amount,
      network: request.network,
      withdrawOrderId: request.withdrawOrderId,
      walletType: request.walletType,
    },
    {
      coin: 'USDT',
      address: HOT_WALLET,
      amount: '13.3',
      network: 'BSC',
      withdrawOrderId: planned.withdrawalId.slice(3),
      walletType: '0',
    },
  );
});

// Spec version 2, decisions 3, 6 and 7 (the owner's live check, 2026-12-12: 5 USDT requested, 5 debited, 4.99
// arrived): Binance takes the fee from the amount sent, so fundkit sends amount + fee; the minimum and the precision
// are decided on that figure, and any change of the fee after the card holds.
test('deducted fee: the minimum and the precision are decided on amount + fee; the amount keeps the token decimals', async () => {
  const rig = await withdrawRig('binance', routes({ bsc: { withdrawFee: '0.8' } }));
  // 9.5 is below the minimum of 10, but 9.5 + 0.8 = 10.3 is sent: planned.
  const reaches = await rig.prepare({ amount: '9.5' });
  assert.equal(reaches.status, 'planned', JSON.stringify(reaches));
  assert.equal(reaches.plan.debit, '10.3');
  // 9.1 + 0.8 = 9.9 is below the minimum: held, naming the amount and the figure sent.
  const below = await rig.prepare({ amount: '9.1' });
  assert.equal(below.error, 'WITHDRAW_BELOW_MINIMUM', JSON.stringify(below));
  assert.match(below.message, /9\.1 USDT/);
  assert.match(below.message, /9\.9 USDT/);
  assert.match(below.message, /Nothing was withdrawn/);
  // A step of 0.01: the amount 10.01 is a multiple, but 10.01 + 0.005 = 10.015 is not.
  const step = await withdrawRig(
    'binance',
    routes({ bsc: { withdrawIntegerMultiple: '0.01', withdrawFee: '0.005' } }),
  );
  const notMultiple = await step.prepare({ amount: '10.01' });
  assert.equal(notMultiple.error, 'AMOUNT_TOO_PRECISE', JSON.stringify(notMultiple));
  assert.match(notMultiple.message, /10\.015/);
  const multiple = await step.prepare({ amount: '10.005' });
  assert.equal(multiple.status, 'planned', JSON.stringify(multiple));
  assert.equal(multiple.plan.debit, '10.01');
  // Decimals of the figure sent: 8 at most (step 0.00000001).
  const fine = await withdrawRig('binance', routes({ bsc: { withdrawFee: '0.000000005' } }));
  const tooFine = await fine.prepare({ amount: '10.00000001' });
  assert.equal(tooFine.error, 'AMOUNT_TOO_PRECISE', JSON.stringify(tooFine));
  assert.match(tooFine.message, /10\.000000015/);
  // The amount itself keeps at most the token's decimals (6 on Arbitrum One), even when amount + fee has fewer.
  const arb = await withdrawRig('binance', routes({ arbitrum: { withdrawFee: '0.0000005' } }));
  const token = await arb.prepare({ amount: '10.0000005', network: 'arbitrum' });
  assert.equal(token.error, 'AMOUNT_TOO_PRECISE', JSON.stringify(token));
  assert.match(token.message, /10\.0000005/);
  assert.equal(
    [rig, step, fine, arb].reduce((n, r) => n + r.sent('POST', '/sapi/v1/capital/withdraw/apply').length, 0),
    0,
  );
});

test('deducted fee: a fresh fee above or below the plan holds with nothing sent; an equal fee sends', async () => {
  for (const fresh of ['0.9', '0.7']) {
    const bsc = { withdrawFee: '0.8' };
    const rig = await withdrawRig('binance', routes({ bsc }));
    const planned = await rig.prepare({ amount: '12.5' });
    assert.equal(planned.status, 'planned', JSON.stringify(planned));
    bsc.withdrawFee = fresh;
    const held = await rig.confirm(planned.withdrawalId);
    assert.equal(held.error, 'WITHDRAW_FEE_CHANGED', `${fresh}: ${JSON.stringify(held)}`);
    assert.equal(held.nothingWithdrawn, true);
    assert.match(held.message, new RegExp(fresh.replace('.', '\\.')));
    assert.equal(rig.sent('POST', '/sapi/v1/capital/withdraw/apply').length, 0);
    const record = rig.journal.readWithdrawal(planned.withdrawalId).record;
    assert.equal(record.state, 'held');
    assert.equal(record.journaledAt, undefined);
  }
  const bsc = { withdrawFee: '0.8' };
  const rig = await withdrawRig('binance', routes({ bsc }));
  const { sent } = await prepareAndSend(rig, { amount: '12.5' });
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  assert.equal(rig.sent('POST', '/sapi/v1/capital/withdraw/apply')[0].amount, '13.3');
});

test('a record journaled by 9c5b37f (fee mode unverified) stays intact and sends the amount unchanged', async () => {
  const old = JSON.parse(
    fs.readFileSync(new URL('./withdrawals-9c5b37f.json', import.meta.url), 'utf8'),
  ).binance;
  const rig = await withdrawRig('binance', routes({ bsc: { withdrawFee: '0.8' } }));
  rig.journal.saveWithdrawal(old);
  const info = inspectWithdrawal(rig.journal.readWithdrawal(old.withdrawalId));
  assert.equal(info.trusted, true, JSON.stringify(info.damage));
  assert.equal(info.record.plan.feeMode, 'unverified');
  const sent = await rig.confirm(old.withdrawalId, { now: () => Date.parse('2026-12-12T10:05:00.000Z') });
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  const requests = rig.sent('POST', '/sapi/v1/capital/withdraw/apply');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].amount, '12.5');
});

test('refusals: each documented code is refused with its cause, and nothing was withdrawn', async () => {
  const cases = [
    [-4026, 'WITHDRAW_EXCEEDS_AVAILABLE'],
    [-4022, 'WITHDRAW_BELOW_MINIMUM'],
    [-4028, 'WITHDRAW_BELOW_MINIMUM'],
    [-4021, 'AMOUNT_TOO_PRECISE'],
    [-4019, 'WITHDRAW_DISABLED'],
    [-4012, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [-4035, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [-4036, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [-4023, 'WITHDRAW_LIMIT_EXCEEDED'],
    [-4016, 'WITHDRAW_LOCKED'],
    [-4017, 'WITHDRAW_LOCKED'],
    [-2015, 'WITHDRAW_PERMISSION_MISSING'],
    [-1002, 'WITHDRAW_PERMISSION_MISSING'],
  ];
  for (const [code, error] of cases) {
    const table = routes();
    table['POST /sapi/v1/capital/withdraw/apply'] = answer(400, { code, msg: 'refused' });
    const rig = await withdrawRig('binance', table);
    const { sent } = await prepareAndSend(rig);
    assert.equal(sent.status, 'refused', `${code} ${JSON.stringify(sent)}`);
    assert.equal(sent.error, error, String(code));
    assert.equal(sent.nothingWithdrawn, true);
    assert.match(sent.message, /Nothing was withdrawn/);
    if (error === 'WITHDRAW_PERMISSION_MISSING') assert.equal(sent.permission, 'Enable Withdrawals');
    if (error === 'WITHDRAW_ADDRESS_NOT_ALLOWED') assert.match(sent.message, /whitelist|new/i);
    assert.equal(rig.sent('POST', '/sapi/v1/capital/withdraw/apply').length, 1);
  }
});

test('unknown: an undocumented code, an HTTP 5XX and a lost response never say nothing was withdrawn', async () => {
  for (const handler of [
    answer(400, { code: -9999, msg: 'new' }),
    answer(503, { code: -4026, msg: 'busy' }),
    lost,
  ]) {
    const table = routes();
    table['POST /sapi/v1/capital/withdraw/apply'] = handler;
    const rig = await withdrawRig('binance', table);
    const { sent } = await prepareAndSend(rig);
    assert.equal(sent.status, 'unknown', JSON.stringify(sent));
    assert.equal(sent.nothingWithdrawn, undefined);
    assert.doesNotMatch(sent.message, /[Nn]othing was withdrawn/);
    assert.match(sent.message, /withdrawal history/);
  }
});

test('statuses: 0/2/4 pending, 3 failed with the reason, 6 success arrives on chain, an undocumented one is unknown', async () => {
  const history = [];
  const rig = await withdrawRig('binance', routes({ history }));
  const { planned, sent } = await prepareAndSend(rig);
  assert.equal(sent.status, 'pending');
  const id = planned.withdrawalId;
  for (const status of [0, 2, 4]) {
    history[0].status = status;
    assert.equal((await rig.status(id)).status, 'pending', String(status));
  }
  history[0].status = 1;
  const odd = await rig.status(id);
  // An undocumented status is unknown, even after a documented pending one.
  assert.equal(odd.status, 'unknown');
  assert.doesNotMatch(odd.message, /[Nn]othing was withdrawn/);
  history[0].status = 6;
  history[0].txId = TX;
  rig.chain = fakeChain({
    receipts: { [TX]: receiptPaying({ token: NETWORKS.bsc.usdt, to: HOT_WALLET, value: 10n * 10n ** 18n }) },
  });
  const arrived = await rig.status(id);
  assert.equal(arrived.status, 'arrived', JSON.stringify(arrived));
  assert.equal(arrived.arrivedAmount, '10');
  assert.equal(arrived.exchangeFee, '0.1');
  assert.equal(rig.sent('POST', '/sapi/v1/capital/withdraw/apply').length, 1);

  const failedHistory = [];
  const failing = await withdrawRig('binance', routes({ history: failedHistory }));
  const second = await prepareAndSend(failing);
  failedHistory[0].status = 3;
  failedHistory[0].info = 'The address is risky';
  const failed = await failing.status(second.planned.withdrawalId);
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
  assert.match(failed.message, /Rejected/);
  assert.match(failed.message, /The address is risky/);
  assert.doesNotMatch(failed.message, /returns|returned/);
});

test('finding it again: a lost answer is resolved by withdrawOrderId; none or two rows stay unknown', async () => {
  const history = [];
  const table = routes({ history });
  const original = table['POST /sapi/v1/capital/withdraw/apply'];
  table['POST /sapi/v1/capital/withdraw/apply'] = (request) => {
    original(request);
    throw new TypeError('fetch failed: socket hang up');
  };
  const rig = await withdrawRig('binance', table);
  const { planned, sent } = await prepareAndSend(rig);
  assert.equal(sent.status, 'unknown');
  const found = await rig.status(planned.withdrawalId);
  assert.equal(found.status, 'pending', JSON.stringify(found));
  assert.equal(found.exchangeId, 'b1');
  history.push({ ...history[0], id: 'b2' });
  // Two rows with this withdrawal's id: no single candidate, so unknown (decision 8).
  assert.equal((await rig.status(planned.withdrawalId)).status, 'unknown');
  const empty = await withdrawRig('binance', routes({ history: [] }));
  empty.routes['POST /sapi/v1/capital/withdraw/apply'] = lost;
  const none = await prepareAndSend(empty);
  const still = await empty.status(none.planned.withdrawalId);
  assert.equal(still.status, 'unknown');
  assert.match(still.message, /no withdrawal with withdrawOrderId/);
  // Two rows with this withdrawal's id: unknown.
  const twice = [];
  const doubled = await withdrawRig('binance', routes({ history: twice }));
  doubled.routes['POST /sapi/v1/capital/withdraw/apply'] = lost;
  const third = await prepareAndSend(doubled);
  const hex = third.planned.withdrawalId.slice(3);
  twice.push(
    { id: 'x1', status: 4, withdrawOrderId: hex, address: HOT_WALLET },
    { id: 'x2', status: 4, withdrawOrderId: hex, address: HOT_WALLET },
  );
  assert.match((await doubled.status(third.planned.withdrawalId)).message, /2 withdrawals/);
});
