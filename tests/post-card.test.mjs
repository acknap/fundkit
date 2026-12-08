// Review round 5, R2-3: after the card, a confirm re-reads the plan's record under the plan lock on
// every branch (approve, decline, dismiss, no answer). If it is no longer the intact `prepared`
// record, it is never overwritten and is answered per decision 13 (possibly sent, never "nothing
// sent"). On 9dcf021 a decline saved `refused` from the pre-card snapshot over a damaged record, and
// a card without an answer said "nothing was sent" for a record that had become damaged.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { body } from './helpers.mjs';
import { APPROVE, prepare, signedTransfer, world } from './world.mjs';

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

const ANSWERS = {
  approve: APPROVE,
  decline: () => ({ action: 'decline' }),
  dismiss: () => ({ action: 'cancel' }),
  'no answer': () => {
    throw new Error('the host could not show the card');
  },
};

test('a record damaged while the card is open is never overwritten, on every card answer, and is possibly sent', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const signer = session.app.credentials.signer();
  let signs = 0;
  const sign = signer.signTransfer.bind(signer);
  signer.signTransfer = (...args) => {
    signs += 1;
    return sign(...args);
  };
  const violations = [];
  for (const [name, answerCard] of Object.entries(ANSWERS)) {
    for (const damage of ['truncated', 'signed elsewhere, tx.hash changed']) {
      const { plan } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
      const file = path.join(w.stateDir, 'plans', `${plan.planId}.json`);
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      let damaged;
      if (damage === 'truncated') {
        damaged = json({ ...record, state: 'signed', tx: await signedTransfer(plan) }).slice(0, 900);
      } else {
        const tx = await signedTransfer(plan);
        damaged = json({ ...record, state: 'broadcast', tx: { ...tx, hash: `0x${'ab'.repeat(32)}` } });
      }
      w.answers.elicit = (params) => {
        // While the card is open, the record changes on disk (another process, or damage).
        fs.writeFileSync(file, damaged);
        return answerCard(params);
      };
      const answer = body(await session.call('topup_confirm', { planId: plan.planId }));
      const problems = [];
      if (fs.readFileSync(file, 'utf8') !== damaged) problems.push('the damaged record was overwritten');
      if (answer.error !== 'PLAN_CORRUPT') problems.push(`error ${JSON.stringify(answer.error)}`);
      if (answer.nothingSent === true) problems.push('nothingSent: true');
      if (/nothing was sent|nothing sent|not sent/i.test(JSON.stringify(answer))) {
        problems.push('says nothing was sent');
      }
      if (answer.possiblySent !== true) problems.push('not possiblySent');
      if (problems.length > 0) {
        violations.push(`${name} / ${damage}: ${problems.join(', ')} ${JSON.stringify(answer)}`);
      }
      // The owner moves the damaged record aside (README), so the next case starts unblocked.
      fs.mkdirSync(path.join(w.stateDir, 'set-aside'), { recursive: true });
      fs.renameSync(file, path.join(w.stateDir, 'set-aside', `${plan.planId}.json`));
    }
  }
  assert.deepEqual(violations, []);
  assert.equal(signs, 0);
  assert.equal(await w.hotTxCount(), 0);
});
