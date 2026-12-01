// Repair round 9, H4: a repeat topup_confirm of a plan whose intact record already holds a
// journaled transaction answers that transaction (its original hash) without taking the plan lock,
// so two concurrent repeats both get the hash. On 8635090 one of each concurrent pair answered
// CONFIRM_IN_PROGRESS with no hash and `nothingSent: true` (10 of 10 pairs).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { confirm, prepare, world } from './world.mjs';

test('H4: 10 concurrent pairs of repeat confirms after settlement -> all 20 return the original hash, one transfer', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { plan } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
  const first = (await confirm(session, plan.planId)).answer;
  assert.equal(first.status, 'sent', JSON.stringify(first));
  assert.equal((await w.outgoing()).length, 1);
  const answers = [];
  for (let pair = 0; pair < 10; pair += 1) {
    const both = await Promise.all([confirm(session, plan.planId), confirm(session, plan.planId)]);
    answers.push(...both.map((one) => one.answer));
  }
  assert.equal(answers.length, 20);
  for (const [i, answer] of answers.entries()) {
    assert.equal(answer.txHash, first.txHash, `answer ${i}: ${JSON.stringify(answer)}`);
    assert.equal(answer.status, 'sent', `answer ${i}: ${JSON.stringify(answer)}`);
    assert.equal(answer.already, true, `answer ${i}`);
    assert.equal(answer.nothingSent, undefined, `answer ${i}`);
    assert.notEqual(answer.error, 'CONFIRM_IN_PROGRESS', `answer ${i}`);
  }
  assert.equal((await w.outgoing()).length, 1, 'still one transfer');
  assert.equal(await w.hotTxCount(), 1);
});
