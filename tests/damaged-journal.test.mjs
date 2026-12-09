// Review round 4, invariant I1: a journal record is trusted only when it is intact; anything else
// is "possibly sent". A record may be answered "nothing sent" only when it is readable, passes its
// integrity checks and is in a state before any signing attempt. Every damaged record (unreadable,
// unparsable, failing a check, missing fields, unknown state) is answered as unknown with the
// transaction hash as journaled, never `nothingSent`, never a bare exception text. Nothing
// recovered from a damaged record decides anything (on 9dcf021 a hold was attributed to the wallet
// and chain recovered from the record). Spec v5 (decision 13 rewritten): a damaged record blocks
// only its own plan and contributes nothing to another plan's nonce, so the tests below expect other
// plans to be sent, with `journalWarning` naming the damaged record (spec v4: JOURNAL_DAMAGED).
//
// On 8cc130c: removing only `tx` from an `unknown` record let a second plan sign the same nonce
// (R2-2); removing only `tx` from a `broadcast` record gave PLAN_NOT_SENT / PLAN_STATE_UNKNOWN with
// nothingSent after a mined transfer (R2-3); a truncated file gave a bare parser error and was
// skipped by the nonce check (R1-N2). Each table below collects every violating case and asserts
// that there are none, so a failure lists all of them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** Each damage turns an intact record (in some state) into the text of a damaged journal file. */
export const DAMAGES = {
  'tx removed': (record) => {
    const copy = { ...record };
    delete copy.tx;
    return json(copy);
  },
  'state removed': (record) => {
    const copy = { ...record };
    delete copy.state;
    return json(copy);
  },
  'unknown state value': (record) => json({ ...record, state: 'settled' }),
  'truncated JSON (after the signed transaction)': (record) => {
    const text = json(record);
    return text.slice(0, text.indexOf('"hash"', text.indexOf('"tx"')));
  },
  'truncated JSON (inside the plan)': (record) => {
    const text = json(record);
    return text.slice(0, Math.floor(text.length * 0.4));
  },
  'empty file': () => '',
  'wrong plan hash': (record) => json({ ...record, plan: { ...record.plan, hotWalletBalance: '1000000' } }),
  'nonce missing (signed transaction removed)': (record) =>
    json({ ...record, tx: { hash: record.tx.hash, signedAt: record.tx.signedAt } }),
};
/** Journal states at or after signing, and `sent` (not a state fundkit writes: unknown). */
export const STATES = ['signed', 'broadcast', 'unknown', 'sent'];

/** Whether a damage keeps the journaled transaction hash (`tx.hash`) readable. */
const keepsHash = (damage) =>
  ![
    'tx removed',
    'empty file',
    'truncated JSON (inside the plan)',
    'truncated JSON (after the signed transaction)',
  ].includes(damage);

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

/** What is wrong with an answer about a damaged record (an empty list when nothing is). */
function damagedAnswerProblems(answer, txHash, damage) {
  const problems = [];
  const text = JSON.stringify(answer);
  if (answer.nothingSent === true) problems.push('nothingSent: true');
  if (/nothing was sent|nothing sent|not sent|not been confirmed/i.test(text)) {
    problems.push('says nothing was sent');
  }
  if (answer.status !== 'unknown') problems.push(`status ${JSON.stringify(answer.status)}`);
  if (answer.error !== 'PLAN_CORRUPT') problems.push(`error ${JSON.stringify(answer.error)}`);
  if (typeof answer.message !== 'string' || !/unknown/.test(answer.message)) {
    problems.push('no plain message');
  }
  if (answer.possiblySent !== true) problems.push('not possiblySent');
  if (keepsHash(damage)) {
    if (answer.txHash !== txHash) problems.push(`txHash ${JSON.stringify(answer.txHash)}`);
    if (!/damaged/.test(answer.txHashSource ?? '')) problems.push('txHashSource does not say damaged');
    // The explorer of the plan's network when the plan passes its hash check, else every explorer.
    if ((answer.explorer ?? answer.explorers?.bsc) !== `https://bscscan.com/tx/${txHash}`) {
      problems.push('no explorer link');
    }
  } else if (damage === 'truncated JSON (after the signed transaction)') {
    // The journaled hash was cut off: the signed bytes are shown, decoded, only as unverified.
    if (answer.txHash !== undefined) {
      problems.push(`txHash ${JSON.stringify(answer.txHash)} where none is journaled`);
    }
    if (answer.unverified?.hashOfSignedBytes !== txHash) {
      problems.push('no unverified hash of the signed bytes');
    }
  }
  return problems;
}

async function answerOf(call) {
  try {
    const result = await call();
    try {
      return body(result);
    } catch {
      return { bare: result?.content?.[0]?.text ?? null };
    }
  } catch (error) {
    return { thrown: String(error?.message ?? error) };
  }
}

test('damaged records: topup_confirm and topup_status never answer "nothing sent" and keep the recoverable hash (damage x state)', async (t) => {
  // A transfer that was signed and journaled but never reached the node (its nonce is unused).
  const w = await world(t, { broadcastFault: 'swallow' });
  const session = await w.open();
  const counter = countSignatures(session);
  const { planId } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const first = (await confirm(session, planId)).answer;
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  const file = path.join(w.stateDir, 'plans', `${planId}.json`);
  const intact = JSON.parse(fs.readFileSync(file, 'utf8'));
  const violations = [];
  for (const [damage, make] of Object.entries(DAMAGES)) {
    for (const state of STATES) {
      fs.writeFileSync(file, make({ ...intact, state }));
      for (const tool of ['topup_confirm', 'topup_status']) {
        const answer = await answerOf(() => session.call(tool, { planId }));
        const problems = damagedAnswerProblems(answer, first.txHash, damage);
        if (problems.length > 0) {
          violations.push(`${damage} / ${state} / ${tool}: ${problems.join(', ')} ${JSON.stringify(answer)}`);
        }
      }
    }
  }
  fs.writeFileSync(file, json(intact));
  assert.deepEqual(violations, []);
  assert.equal(counter.signs, 1, 'only the first confirm signed');
  assert.equal(await w.hotTxCount(), 0);
});

test('damaged records after a mined transfer: never PLAN_NOT_SENT or nothingSent (R2-3), damage x state', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { planId } = (await prepare(session, { exchange: 'bybit', amount: '2' })).answer.plan;
  const sent = (await confirm(session, planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  const file = path.join(w.stateDir, 'plans', `${planId}.json`);
  const intact = JSON.parse(fs.readFileSync(file, 'utf8'));
  const violations = [];
  for (const [damage, make] of Object.entries(DAMAGES)) {
    for (const state of STATES) {
      fs.writeFileSync(file, make({ ...intact, state }));
      for (const tool of ['topup_status', 'topup_confirm']) {
        const answer = await answerOf(() => session.call(tool, { planId }));
        const problems = damagedAnswerProblems(answer, sent.txHash, damage);
        if (problems.length > 0) {
          violations.push(`${damage} / ${state} / ${tool}: ${problems.join(', ')} ${JSON.stringify(answer)}`);
        }
      }
    }
  }
  assert.deepEqual(violations, []);
  assert.equal((await w.outgoing()).length, 1);
});

test('damaged records contribute nothing to another plan (spec v5): each later plan is sent with its own hash and the warning; the earlier plan is reported honestly (damage x state)', async (t) => {
  const w = await world(t, { broadcastFault: 'swallow', balance: '100' });
  const session = await w.open();
  const earlier = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan.planId;
  const first = (await confirm(session, earlier)).answer;
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  const counter = countSignatures(session);
  const file = path.join(w.stateDir, 'plans', `${earlier}.json`);
  const intact = JSON.parse(fs.readFileSync(file, 'utf8'));
  // The node takes broadcasts again: a later plan that signs is sent.
  w.proxy.fault = null;
  const violations = [];
  const hashes = new Set([first.txHash]);
  let n = 0;
  for (const [damage, make] of Object.entries(DAMAGES)) {
    for (const state of STATES) {
      fs.writeFileSync(file, make({ ...intact, state }));
      // Another amount each time: the same amount to the same address with the damaged plan's nonce
      // would be its very transaction (tests/damaged-per-plan.test.mjs, DUPLICATE_TRANSACTION).
      n += 1;
      const amount = `1.${String(n).padStart(2, '0')}`;
      const later = (await prepare(session, { exchange: 'bybit', amount })).answer.plan.planId;
      const answer = await answerOf(() => session.call('topup_confirm', { planId: later }));
      const problems = [];
      if (answer.status !== 'sent') problems.push(`status ${JSON.stringify(answer.status ?? answer.error)}`);
      if (hashes.has(answer.txHash)) {
        problems.push(
          `hash ${answer.txHash}${answer.txHash === first.txHash ? ' (shared with the damaged plan)' : ''}`,
        );
      }
      hashes.add(answer.txHash);
      if (answer.journalWarning?.damagedRecords?.[0]?.planId !== earlier) {
        problems.push('the warning does not name the earlier plan');
      }
      if (!/A damaged journal record/.test(answer.journalWarning?.unblock ?? '')) {
        problems.push('no pointer to the troubleshooting procedure');
      }
      const repeated = await answerOf(() => session.call('topup_confirm', { planId: earlier }));
      problems.push(...damagedAnswerProblems(repeated, first.txHash, damage).map((p) => `earlier: ${p}`));
      if (problems.length > 0) {
        violations.push(`${damage} / ${state}: ${problems.join(', ')} ${JSON.stringify(answer)}`);
      }
    }
  }
  assert.deepEqual(violations, []);
  const later = Object.keys(DAMAGES).length * STATES.length;
  assert.equal(counter.signs, later, 'each later plan signed once; the damaged plan never again');
  assert.equal(await w.hotTxCount(), later);
  assert.equal((await w.outgoing()).length, later);
  // The damaged plan's transaction (nonce 0, never taken by the node) and the first later plan's
  // competed for one nonce; the later one mined. Restored intact, the earlier plan is reported
  // honestly: never credited without the credit, never "nothing sent".
  fs.writeFileSync(file, json(intact));
  const status = body(await session.call('topup_status', { planId: earlier }));
  assert.equal(status.txHash, first.txHash, JSON.stringify(status));
  assert.notEqual(status.status, 'credited');
  assert.equal(status.nothingSent, undefined);
  assert.equal(status.journalWarning, undefined);
});

test('a damaged record blocks only its own plan whatever it can be attributed to (spec v5): both chains sign, with the warning; moving it out of plans/ ends the warning', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const bsc = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan.planId;
  const arbitrum = (await prepare(session, { exchange: 'binance', amount: '1', network: 'arbitrum' })).answer
    .plan.planId;
  const counter = countSignatures(session);
  const stray = 'tp-0123456789abcdef0123456789abcdef';
  const strayFile = path.join(w.stateDir, 'plans', `${stray}.json`);
  // A record file with nothing readable in it, then one that names the hot wallet on BSC (on
  // 9dcf021 the second one held only BSC and Arbitrum signed).
  for (const text of [
    '{"version": 1, "state": "sig',
    '{\n  "version": 1,\n  "state": "signed",\n  "plan": {\n    "hotWallet": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",\n' +
      '    "network": {\n      "key": "bsc",\n      "chainId": 56\n',
  ]) {
    fs.writeFileSync(strayFile, text);
    for (const planId of [bsc, arbitrum]) {
      const answer = (await confirm(session, planId)).answer;
      assert.equal(answer.status, 'sent', JSON.stringify(answer));
      assert.equal(answer.journalWarning.damagedRecords[0].planId, stray);
      assert.match(answer.journalWarning.message, /blocks only its own plan/);
      assert.match(answer.journalWarning.unblock, /A damaged journal record/);
    }
    const strayStatus = body(await session.call('topup_status', { planId: stray }));
    assert.equal(strayStatus.error, 'PLAN_CORRUPT', JSON.stringify(strayStatus));
    assert.equal(strayStatus.status, 'unknown');
    assert.notEqual(strayStatus.nothingSent, true);
    assert.equal(strayStatus.hotWallet, undefined, 'no wallet taken from the damaged record');
    assert.equal(strayStatus.network, undefined, 'no network taken from the damaged record');
  }
  assert.equal(counter.signs, 2, 'each plan signed once, while the stray record was damaged');
  // The owner moves the record out of plans/ (README): the warning ends.
  fs.mkdirSync(path.join(w.stateDir, 'set-aside'));
  fs.renameSync(strayFile, path.join(w.stateDir, 'set-aside', `${stray}.json`));
  const after = (await confirm(session, bsc)).answer;
  assert.equal(after.already, true);
  assert.equal(after.journalWarning, undefined);
  assert.equal(counter.signs, 2);
});

test('an intact refused or prepared record is the only "nothing sent" answer; a hash-failing prepared record is unknown', async (t) => {
  const w = await world(t);
  w.answers.elicit = () => ({ action: 'decline' });
  const session = await w.open();
  const declined = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan.planId;
  assert.equal((await confirm(session, declined)).answer.error, 'CARD_DECLINED');
  const prepared = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan.planId;
  for (const planId of [declined, prepared]) {
    const answer = body(await session.call('topup_status', { planId }));
    assert.equal(answer.error, 'PLAN_NOT_SENT', JSON.stringify(answer));
    assert.equal(answer.nothingSent, true);
  }
  const file = path.join(w.stateDir, 'plans', `${prepared}.json`);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, json({ ...record, plan: { ...record.plan, amount: '9' } }));
  for (const tool of ['topup_status', 'topup_confirm']) {
    const answer = body(await session.call(tool, { planId: prepared }));
    assert.equal(answer.error, 'PLAN_CORRUPT', JSON.stringify(answer));
    assert.equal(answer.status, 'unknown');
    assert.notEqual(answer.nothingSent, true);
  }
});
