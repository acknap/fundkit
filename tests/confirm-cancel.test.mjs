// Repair round 6 (R1-d): when the MCP client cancels topup_confirm (here: its request timeout, which
// makes the client send notifications/cancelled) while the card is still open, the card counts as
// unanswered: an approval that arrives afterwards signs nothing, and the plan stays confirmable
// until it expires. On ed50302 the late approval still signed and broadcast the transfer, and the
// assistant, whose call had already ended, never got the result.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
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

test('R1-d: the client times out topup_confirm while the card is open; a later approval signs nothing and the plan stays confirmable', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const signatures = countSignatures(session);
  const { planId } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  let answered = 0;
  w.answers.elicit = async () => {
    await sleep(1_500);
    answered += 1;
    return APPROVE();
  };
  await assert.rejects(session.call('topup_confirm', { planId }, { timeout: 300 }), (error) =>
    /timed out|timeout/i.test(error.message),
  );
  // Let the owner's (late) approval arrive and the server finish whatever it does with it.
  for (let i = 0; i < 40 && answered === 0; i += 1) await sleep(100);
  await sleep(1_000);
  assert.equal(answered, 1, 'the card was answered after the client gave up');
  assert.equal(signatures.signs, 0, 'nothing was signed');
  assert.equal(await w.hotTxCount('bsc'), 0);
  assert.equal((await w.outgoing('bsc')).length, 0);
  const status = body(await session.call('topup_status', { planId }));
  assert.equal(status.error, 'PLAN_NOT_SENT', JSON.stringify(status));
  assert.equal(status.state, 'prepared', 'not refused: the plan stays confirmable');
  // The plan is still confirmable: a new call with a prompt answer sends it.
  w.answers.elicit = APPROVE;
  const { answer } = await confirm(session, planId);
  assert.equal(answer.status, 'sent', JSON.stringify(answer));
  assert.equal(signatures.signs, 1);
});

test('R1-d: a cancellation after the card was approved does not undo the approval (the transfer goes on)', async (t) => {
  // The rule covers the card only: once approved, the confirm proceeds; topup_status reports it.
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const { planId } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  w.answers.elicit = () => {
    // Slow down the first read after approval past the client's timeout.
    w.proxy.onRequest = async (data) => {
      if (data.includes('eth_chainId') || data.includes('eth_call')) await held;
    };
    return APPROVE();
  };
  const pending = session.call('topup_confirm', { planId }, { timeout: 500 });
  await assert.rejects(pending, (error) => /timed out|timeout/i.test(error.message));
  w.proxy.onRequest = null;
  release();
  for (let i = 0; i < 100; i += 1) {
    const status = body(await session.call('topup_status', { planId }));
    if (status.txHash) break;
    await sleep(100);
  }
  const status = body(await session.call('topup_status', { planId }));
  assert.ok(status.txHash, JSON.stringify(status));
  assert.equal((await w.outgoing('bsc')).length, 1);
});
