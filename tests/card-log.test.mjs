// Spec v3, D-C1 and D-C2 (criterion 11). The `next` of topup_prepare and the description of
// topup_confirm tell the agent to call topup_confirm alone, never in the same batch as other tool
// calls, and that the card stays open until the plan's expiresAt (live check of 2026-12-09: a
// topup_confirm batched with another call got no card). fundkit writes one stderr line when it
// sends the card request and one when the wait ends (answer, decline, no answer or cancellation),
// each with the plan id and the time, and no secrets.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { FAKE_KEYS, TEST_KEY } from './helpers.mjs';
import { APPROVE, confirm, prepare, world } from './world.mjs';

const HINT = /Call topup_confirm alone, never in the same batch as other tool calls/;
const ISO = '\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z';

function cardLines(w, planId) {
  const escaped = planId.replace(/[-]/g, '\\-');
  const sent = new RegExp(
    `^fundkit: card for plan ${escaped} sent at (${ISO}); it stays open until ${ISO}\\n$`,
  );
  const ended = new RegExp(`^fundkit: card for plan ${escaped}: wait ended at (${ISO}): (.+)\\n$`);
  return {
    sent: w.logs.filter((line) => sent.test(line)),
    ended: w.logs.filter((line) => ended.test(line)).map((line) => ended.exec(line)[2]),
  };
}

function assertNoSecrets(w, lines) {
  const secrets = [TEST_KEY, TEST_KEY.slice(2), w.token, ...Object.values(FAKE_KEYS)];
  for (const line of lines) {
    for (const secret of secrets) {
      assert.ok(!line.toLowerCase().includes(String(secret).toLowerCase()), `a secret in: ${line}`);
    }
  }
}

test('D-C1: the hint is in the next of topup_prepare and in the description of topup_confirm', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '1' });
  assert.equal(answer.status, 'planned', JSON.stringify(answer));
  assert.match(answer.next, HINT);
  assert.ok(
    answer.next.includes(`the card stays open until ${answer.plan.expiresAt}`),
    `next: ${answer.next}`,
  );
  const { tools } = await session.client.listTools();
  const description = tools.find((tool) => tool.name === 'topup_confirm').description;
  assert.match(description, /Call it alone, never in the same batch as other tool calls/);
  assert.match(description, /the card stays open until the plan's expiresAt/);
});

test('D-C2: one line when the card is sent and one when the wait ends, for an approval and a decline', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const first = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  assert.equal((await confirm(session, first.planId)).answer.status, 'sent');
  const approved = cardLines(w, first.planId);
  assert.equal(approved.sent.length, 1, w.logs.join(''));
  assert.deepEqual(approved.ended, ['approved']);
  // The sent line comes before the end line.
  const sentAt = w.logs.indexOf(approved.sent[0]);
  const endedAt = w.logs.findIndex((line) => line.includes(`card for plan ${first.planId}: wait ended`));
  assert.ok(sentAt < endedAt);

  w.answers.elicit = () => ({ action: 'decline' });
  const second = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  assert.equal((await confirm(session, second.planId)).answer.error, 'CARD_DECLINED');
  assert.deepEqual(cardLines(w, second.planId).ended, ['declined']);
  assert.equal(cardLines(w, second.planId).sent.length, 1);

  w.answers.elicit = () => ({ action: 'cancel' });
  const third = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  assert.equal((await confirm(session, third.planId)).answer.error, 'CARD_DECLINED');
  assert.deepEqual(cardLines(w, third.planId).ended, ['dismissed']);
  assertNoSecrets(w, w.logs);
});

test('D-C2: no answer (the card timed out, the request failed) and cancellation each end with their own line', async (t) => {
  const w = await world(t);
  const session = await w.open();

  // Timed out: the plan expires 1.5 s from now on the server clock.
  w.answers.elicit = () => new Promise(() => {});
  const silent = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  w.clock.offsetMs = 15 * 60_000 - 1_500;
  assert.equal((await confirm(session, silent.planId, { timeout: 60_000 })).answer.error, 'CARD_NO_ANSWER');
  w.clock.offsetMs = 0;
  assert.deepEqual(cardLines(w, silent.planId).ended, ['no answer (timed out)']);
  assert.equal(cardLines(w, silent.planId).sent.length, 1);

  // The request failed (the host lost the card).
  w.answers.elicit = () => {
    throw new Error('the host lost the card');
  };
  const lost = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  assert.equal((await confirm(session, lost.planId)).answer.error, 'CARD_NO_ANSWER');
  assert.deepEqual(cardLines(w, lost.planId).ended, ['no answer (request failed)']);

  // The client cancels the topup_confirm call while the card is open.
  w.answers.elicit = async () => {
    await sleep(1_000);
    return APPROVE();
  };
  const cancelled = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  await assert.rejects(session.call('topup_confirm', { planId: cancelled.planId }, { timeout: 200 }));
  for (let i = 0; i < 50 && cardLines(w, cancelled.planId).ended.length === 0; i += 1) await sleep(100);
  assert.deepEqual(cardLines(w, cancelled.planId).ended, [
    'cancelled (the client cancelled the topup_confirm call)',
  ]);
  assert.equal(cardLines(w, cancelled.planId).sent.length, 1);
  assertNoSecrets(w, w.logs);
  assert.equal((await w.outgoing()).length, 0);
});
