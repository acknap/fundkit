// Review round 4, invariant I2: a plan's expiry is checked after every read, wait and estimate of
// the confirm and immediately before the signer is called (and once more before a signed
// transaction is journaled). The clock is moved past the plan's expiry while each step is in
// flight: nothing may be signed or sent. On 8cc130c the last expiry check came before the address
// re-read, so in each case the signer ran and one transfer was mined after expiry (R2-4, R1-N3).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { body, TEST_KEY_ADDRESS } from './helpers.mjs';
import { APPROVE, confirm, prepare, world } from './world.mjs';

const PAST_EXPIRY_MS = 16 * 60_000;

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

/**
 * Prepare a Binance plan on BSC, then confirm it with `during(w, session)` arming a hook that moves
 * the clock past the plan's expiry while one step of the confirm runs. Returns the confirm answer.
 */
async function expireDuring(t, arm) {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open({ walletLockWaitMs: 5_000 });
  const counter = countSignatures(session);
  const { plan } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
  let fired = 0;
  const expire = () => {
    fired += 1;
    w.clock.offsetMs = PAST_EXPIRY_MS;
  };
  // Arm only once the owner approved: the steps under test all run after the card.
  w.answers.elicit = () => {
    arm(w, session, expire);
    return APPROVE();
  };
  const { answer } = await confirm(session, plan.planId);
  assert.ok(fired > 0, 'the clock was moved during the step');
  assert.equal(answer.error, 'PLAN_EXPIRED', JSON.stringify(answer));
  assert.equal(answer.nothingSent, true);
  assert.match(answer.message, /expired/);
  assert.equal(counter.signs, 0, 'the signer was never called');
  assert.equal(await w.hotTxCount(), 0);
  assert.equal((await w.outgoing()).length, 0, 'no transfer');
  const status = body(await session.call('topup_status', { planId: plan.planId }));
  assert.equal(status.error, 'PLAN_NOT_SENT', JSON.stringify(status));
  assert.equal(status.state, 'refused');
  return { w, session, answer, counter };
}

test('expiry: the clock passes expiry during the deposit-address re-read -> nothing signed or sent', async (t) => {
  await expireDuring(t, (w, session, expire) => {
    const client = w.clients.binance;
    const read = client.fetchDepositAddress.bind(client);
    client.fetchDepositAddress = async (...args) => {
      expire();
      return read(...args);
    };
  });
});

test('expiry: the clock passes expiry while the confirm waits for the wallet lock -> nothing signed or sent', async (t) => {
  await expireDuring(t, (w, session, expire) => {
    const release = session.app.journal.walletLock(56, TEST_KEY_ADDRESS);
    assert.ok(release);
    setTimeout(() => {
      expire();
      release();
    }, 500);
  });
});

test('expiry: the clock passes expiry during the chain reads (chain id, decimals, balance, nonce) -> nothing signed or sent', async (t) => {
  for (const method of ['eth_chainId', 'eth_call', 'eth_getTransactionCount']) {
    await t.test(method, async (st) => {
      await expireDuring(st, (w, session, expire) => {
        w.proxy.onRequest = async (data) => {
          if (data.includes(`"${method}"`)) expire();
        };
      });
    });
  }
});

test('expiry: the clock passes expiry during the fee reads and gas estimate -> nothing signed or sent', async (t) => {
  for (const method of ['eth_getBlockByNumber', 'eth_estimateGas']) {
    await t.test(method, async (st) => {
      await expireDuring(st, (w, session, expire) => {
        w.proxy.onRequest = async (data) => {
          if (data.includes(`"${method}"`)) expire();
        };
      });
    });
  }
});

test('expiry: the clock passes expiry while the signer signs -> the signature is discarded, never journaled or sent', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { plan } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
  const signer = session.app.credentials.signer();
  const sign = signer.signTransfer.bind(signer);
  let signs = 0;
  signer.signTransfer = async (...args) => {
    signs += 1;
    const signed = await sign(...args);
    w.clock.offsetMs = PAST_EXPIRY_MS;
    return signed;
  };
  const { answer } = await confirm(session, plan.planId);
  assert.equal(answer.error, 'PLAN_EXPIRED', JSON.stringify(answer));
  assert.match(answer.message, /discarded/);
  assert.equal(signs, 1);
  assert.equal(session.app.journal.load(plan.planId).tx, undefined, 'nothing journaled');
  assert.equal(await w.hotTxCount(), 0);
  assert.equal((await w.outgoing()).length, 0);
});
