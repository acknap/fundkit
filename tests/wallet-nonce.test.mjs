// Review round 3, D1: nonce ownership per hot wallet and chain. Two approved plans never sign the
// same transaction: a cross-process wallet+chain lock is held from nonce selection through
// journaling the signed transaction and the broadcast attempt, and a confirm holds while another
// plan on the same wallet and chain has a journaled transaction whose nonce is not yet used on
// chain. On 7fdef90 two sessions confirming equal plans at once signed the same transaction (one
// hash, one transfer) and both plans were later reported credited.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { binanceDeposit } from './fakes.mjs';
import { body, TEST_KEY_ADDRESS } from './helpers.mjs';
import { APPROVE, confirm, nonceReservation, prepare, world } from './world.mjs';

const WORKER = fileURLToPath(new URL('./confirm-worker.mjs', import.meta.url));
const HOLDS = ['WALLET_BUSY', 'EARLIER_TRANSFER_UNRESOLVED'];

function runWorker(w, planId, startAt) {
  return new Promise((resolve, reject) => {
    const config = JSON.stringify({ env: w.env, token: w.token, planId, delayMs: 300 });
    const child = spawn(process.execPath, [WORKER, config, String(startAt)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('exit', (code) =>
      code === 0 ? resolve(JSON.parse(out.trim())) : reject(new Error(`confirm worker ${code}: ${err}`)),
    );
  });
}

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

/** Each answer is a transaction (sent/unknown with a hash) or a hold naming why; hashes are distinct. */
function checkPair(answers, planIds) {
  const withTx = answers.filter((a) => typeof a.txHash === 'string');
  assert.ok(
    answers.some((a) => a.status === 'sent'),
    `at least one plan sends: ${JSON.stringify(answers)}`,
  );
  assert.equal(new Set(withTx.map((a) => a.txHash)).size, withTx.length, JSON.stringify(answers));
  for (const [i, answer] of answers.entries()) {
    if (answer.txHash) {
      assert.ok(['sent', 'unknown'].includes(answer.status), JSON.stringify(answer));
      assert.notEqual(answer.already, true, JSON.stringify(answer));
      continue;
    }
    assert.ok(HOLDS.includes(answer.error), JSON.stringify(answer));
    assert.equal(answer.nothingSent, true);
    if (answer.error === 'EARLIER_TRANSFER_UNRESOLVED') {
      assert.equal(answer.blockingPlan.planId, planIds[1 - i], JSON.stringify(answer));
      assert.match(answer.message, /topup_status/);
    }
  }
  return withTx.map((a) => a.txHash);
}

test('two OS processes confirming two equal plans on one wallet at once never sign the same transaction', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const hashes = [];
  const plans = [];
  for (let round = 0; round < 3; round += 1) {
    const planIds = [];
    for (let i = 0; i < 2; i += 1) {
      const { answer } = await prepare(session, { exchange: 'binance', amount: '1' });
      assert.equal(answer.status, 'planned', JSON.stringify(answer));
      planIds.push(answer.plan.planId);
    }
    const startAt = Date.now() + 4000;
    const answers = await Promise.all(planIds.map((planId) => runWorker(w, planId, startAt)));
    t.diagnostic(JSON.stringify(answers.map((a) => a.status ?? a.error)));
    const roundHashes = checkPair(answers, planIds);
    if (roundHashes.length === 2) {
      const { client } = w.chains.bsc.anvil;
      const nonces = await Promise.all(
        roundHashes.map(async (hash) => (await client.getTransaction({ hash })).nonce),
      );
      assert.equal(Math.abs(nonces[0] - nonces[1]), 1, `distinct, consecutive nonces: ${nonces}`);
    }
    hashes.push(...roundHashes);
    plans.push(...answers.filter((a) => a.txHash).map((a) => ({ planId: a.planId, txHash: a.txHash })));
  }
  assert.equal(new Set(hashes).size, hashes.length, 'never the same transaction twice');
  const transfers = await w.outgoing();
  assert.equal(transfers.length, hashes.length, 'one transfer per reported transaction');
  assert.deepEqual(new Set(transfers.map((e) => e.transactionHash)), new Set(hashes));
  // Each plan's credit is its own transfer.
  w.clients.binance.state.deposits = hashes.map((txId) => binanceDeposit({ txId, status: 1, amount: '1' }));
  for (const { planId, txHash } of plans) {
    const status = body(await session.call('topup_status', { planId }));
    assert.equal(status.status, 'credited', JSON.stringify(status));
    assert.equal(status.txHash, txHash);
  }
});

test('one session confirming two plans on one wallet at once: distinct transactions, consecutive nonces', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const planIds = [];
  for (let i = 0; i < 2; i += 1) {
    planIds.push((await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan.planId);
  }
  const answers = (await Promise.all(planIds.map((planId) => confirm(session, planId)))).map((r) => r.answer);
  const hashes = checkPair(answers, planIds);
  assert.equal((await w.outgoing()).length, hashes.length);
});

test('restart after an ambiguous broadcast: a new plan on that wallet and chain holds, naming the earlier plan, until its nonce is used', async (t) => {
  const w = await world(t, { broadcastFault: 'swallow' });
  const first = await w.open();
  const earlier = (await prepare(first, { exchange: 'binance', amount: '1' })).answer.plan.planId;
  const unknown = (await confirm(first, earlier)).answer;
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  await first.close();

  const restarted = await w.open();
  const counter = countSignatures(restarted);
  const { answer: later } = await prepare(restarted, { exchange: 'bybit', amount: '1' });
  assert.equal(later.status, 'planned', JSON.stringify(later));
  const held = (await confirm(restarted, later.plan.planId)).answer;
  assert.equal(held.error, 'EARLIER_TRANSFER_UNRESOLVED', JSON.stringify(held));
  assert.equal(held.hold, true);
  assert.equal(held.nothingSent, true);
  assert.equal(held.planId, later.plan.planId);
  assert.equal(held.blockingPlan.planId, earlier);
  assert.equal(held.blockingPlan.txHash, unknown.txHash);
  assert.equal(held.blockingPlan.explorer, unknown.explorer);
  assert.equal(held.blockingPlan.nonce, 0);
  assert.match(held.message, new RegExp(earlier));
  assert.match(held.message, /topup_status/);
  assert.equal(restarted.cards.length, 0, 'no card for a plan that cannot be signed');
  assert.equal(counter.signs, 0);
  // The deferred plan reports its state accurately: not sent, still confirmable.
  const deferred = body(await restarted.call('topup_status', { planId: later.plan.planId }));
  assert.equal(deferred.error, 'PLAN_NOT_SENT', JSON.stringify(deferred));
  assert.equal(deferred.nothingSent, true);
  assert.equal(deferred.state, 'prepared');
  assert.match(deferred.message, /not been confirmed/);
  // Another chain of the same wallet is not blocked.
  const arbitrum = (await prepare(restarted, { exchange: 'binance', amount: '1', network: 'arbitrum' }))
    .answer;
  assert.equal((await confirm(restarted, arbitrum.plan.planId)).answer.status, 'sent');
  // Still held on BSC; then the wallet's nonce 0 is used by another transaction.
  assert.equal((await confirm(restarted, later.plan.planId)).answer.error, 'EARLIER_TRANSFER_UNRESOLVED');
  const { anvil } = w.chains.bsc;
  await anvil.client.impersonateAccount({ address: TEST_KEY_ADDRESS });
  const other = await anvil.client.sendTransaction({
    account: TEST_KEY_ADDRESS,
    to: TEST_KEY_ADDRESS,
    value: 0n,
    chain: null,
  });
  await anvil.client.waitForTransactionReceipt({ hash: other });
  w.proxy.fault = null;
  const sent = (await confirm(restarted, later.plan.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  assert.notEqual(sent.txHash, unknown.txHash);
  assert.equal((await anvil.client.getTransaction({ hash: sent.txHash })).nonce, 1);
  assert.equal(counter.signs, 2, 'one signature on Arbitrum, one on BSC');
  const earlierStatus = body(await restarted.call('topup_status', { planId: earlier }));
  assert.equal(earlierStatus.status, 'unknown', JSON.stringify(earlierStatus));
  assert.equal((await w.outgoing()).length, 1);
});

test('a confirm waits while another holds the wallet lock, and holds WALLET_BUSY if it is never released', async (t) => {
  const w = await world(t);
  const session = await w.open({ walletLockWaitMs: 1500 });
  const { journal } = session.app;
  const planId = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan.planId;
  let release = journal.walletLock(56, TEST_KEY_ADDRESS);
  assert.ok(release);
  const busy = (await confirm(session, planId)).answer;
  assert.equal(busy.error, 'WALLET_BUSY', JSON.stringify(busy));
  assert.equal(busy.nothingSent, true);
  assert.equal(await w.hotTxCount(), 0);
  // Released while the confirm waits: it then signs and sends once.
  setTimeout(() => release(), 500);
  const sent = (await confirm(session, planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  release = journal.walletLock(56, TEST_KEY_ADDRESS);
  assert.ok(release, 'the confirm released the wallet lock');
  release();
  w.answers.elicit = APPROVE;
});

test('status: two plans journaled with one transaction (as 7fdef90 could write) -> the credit is reported once', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { journal } = session.app;
  const a = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan.planId;
  const b = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan.planId;
  const sent = (await confirm(session, a)).answer;
  assert.equal(sent.status, 'sent');
  const recordA = journal.load(a);
  const recordB = journal.load(b);
  // Repair round 7 (F3): a signed record is intact only with a nonce reservation bound to its own
  // plan and equal to its transaction's nonce; this one passes every check.
  journal.save({
    ...recordB,
    state: 'unknown',
    nonceReservation: nonceReservation(recordB.plan, recordA.nonceReservation.nonce),
    tx: { ...recordA.tx, signedAt: new Date().toISOString() },
  });
  w.clients.binance.state.deposits = [binanceDeposit({ txId: sent.txHash, status: 1, amount: '1' })];
  const statusA = body(await session.call('topup_status', { planId: a }));
  assert.equal(statusA.status, 'credited', JSON.stringify(statusA));
  const statusB = body(await session.call('topup_status', { planId: b }));
  assert.equal(statusB.status, 'unknown', JSON.stringify(statusB));
  assert.equal(statusB.sharedWith, a);
  assert.match(statusB.message, new RegExp(a));
  assert.equal(statusB.txHash, sent.txHash);
});
