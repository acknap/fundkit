// Repair round 6 (arbiter's ruling E3): after the owner approves the card, topup_confirm reads the
// selected network's status again (deposit enabled, published minimum, dust threshold, memo flag)
// and applies the same exact-decimal rules as topup_prepare. A change while the card was open that
// would now hold the plan holds it: nothing is signed. On ed50302 the minimum was never read again,
// so a 2 USDT plan was sent after the minimum rose from 1 to 4.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { body } from './helpers.mjs';
import { APPROVE, confirm, prepare, world } from './world.mjs';

function countSignatures(session) {
  const signer = session.app.credentials.signer();
  const counter = { signs: 0 };
  const sign = signer.signTransfer.bind(signer);
  signer.signTransfer = (...args) => {
    counter.signs += 1;
    return sign(...args);
  };
  return counter;
}

/** Changes made to the exchange's network row while the card is open, and the expected answer. */
const CHANGES = {
  'binance: depositMin 1 -> 4': {
    exchange: 'binance',
    initial: { depositMin: '1' },
    changed: { depositMin: '4' },
    code: 'BELOW_DEPOSIT_MINIMUM',
  },
  'binance: deposits disabled': {
    exchange: 'binance',
    initial: { depositMin: '1' },
    changed: { depositEnable: false },
    code: 'DEPOSIT_DISABLED',
  },
  'binance: busy': { exchange: 'binance', initial: {}, changed: { busy: true }, code: 'DEPOSIT_DISABLED' },
  'binance: depositDust 0.01 -> 5 (no depositMin)': {
    exchange: 'binance',
    initial: {},
    changed: { depositDust: '5' },
    code: 'BELOW_DEPOSIT_DUST',
  },
  'binance: depositMin becomes a non-decimal': {
    exchange: 'binance',
    initial: { depositMin: '1' },
    changed: { depositMin: 1 },
    code: 'DEPOSIT_MINIMUM_UNREADABLE',
  },
  'binance: memo required (withdrawTag true)': {
    exchange: 'binance',
    initial: {},
    changed: { withdrawTag: true },
    code: 'MEMO_REQUIRED',
  },
  'bybit: depositMin 1 -> 4': {
    exchange: 'bybit',
    initial: { depositMin: '1' },
    changed: { depositMin: '4' },
    code: 'BELOW_DEPOSIT_MINIMUM',
  },
  'bybit: deposits suspended (chainDeposit "0")': {
    exchange: 'bybit',
    initial: { depositMin: '1' },
    changed: { chainDeposit: '0' },
    code: 'DEPOSIT_DISABLED',
  },
  'bybit: minimum at exactly 2.0000000000000000000000000000000000001': {
    exchange: 'bybit',
    initial: { depositMin: '1' },
    changed: { depositMin: '2.0000000000000000000000000000000000001' },
    code: 'BELOW_DEPOSIT_MINIMUM',
  },
};

test('E3: a network status change while the card is open that would now hold the plan holds it; nothing is signed', async (t) => {
  for (const [name, change] of Object.entries(CHANGES)) {
    await t.test(name, async (st) => {
      const key = change.exchange === 'binance' ? 'networks' : 'chains';
      const w = await world(st, { [change.exchange]: { [key]: { bsc: change.initial } } });
      const session = await w.open();
      const signatures = countSignatures(session);
      const { answer: prepared } = await prepare(session, { exchange: change.exchange, amount: '2' });
      assert.equal(prepared.status, 'planned', JSON.stringify(prepared));
      const { planId } = prepared.plan;
      const state = w.clients[change.exchange].state[key];
      w.answers.elicit = () => {
        state.bsc = { ...state.bsc, ...change.changed };
        return APPROVE();
      };
      const { answer } = await confirm(session, planId);
      assert.equal(answer.error, change.code, JSON.stringify(answer));
      assert.equal(answer.hold, true);
      assert.equal(answer.nothingSent, true);
      assert.match(answer.message, /BNB Smart Chain/);
      assert.equal(signatures.signs, 0, 'the signer was never called');
      assert.equal(await w.hotTxCount('bsc'), 0);
      assert.equal((await w.outgoing('bsc')).length, 0);
      const status = body(await session.call('topup_status', { planId }));
      assert.equal(status.error, 'PLAN_NOT_SENT', JSON.stringify(status));
      assert.equal(status.state, 'prepared', 'a transient hold: the plan stays confirmable until it expires');
    });
  }
});

test('E3: a minimum change that still allows the amount (1 -> 2, amount 2) is sent', async (t) => {
  const w = await world(t, { bybit: { chains: { bsc: { depositMin: '1' } } } });
  const session = await w.open();
  const { planId } = (await prepare(session, { exchange: 'bybit', amount: '2' })).answer.plan;
  w.answers.elicit = () => {
    w.clients.bybit.state.chains.bsc = { ...w.clients.bybit.state.chains.bsc, depositMin: '2' };
    return APPROVE();
  };
  const { answer } = await confirm(session, planId);
  assert.equal(answer.status, 'sent', JSON.stringify(answer));
  assert.equal((await w.outgoing('bsc')).length, 1);
});
