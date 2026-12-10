// The owner's procedure for a damaged journal record (decision 13; spec v3: in docs/troubleshooting.md). Spec v5: a damaged record blocks
// only its own plan, so the procedure no longer resumes signing; it resolves the owner's view of
// that plan. Kept from repair round 9 (H2): the owner checks the recorded hash on the explorer
// before acting on it (it is not verified, and a signed transaction no node shows now may still be
// mined later), and "Cancel it" in "Unblocking a held wallet" ends the approved transfer only once
// the cancellation is mined. The PLAN_CORRUPT answer and the journal warning say the same.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const GUIDE = fs.readFileSync(path.join(ROOT, 'docs', 'troubleshooting.md'), 'utf8');
const DAMAGED_ID = `tp-${'d'.repeat(32)}`;

/** The section under the heading `## title`, through the next heading of that level. */
function section(title) {
  const start = GUIDE.indexOf(`\n## ${title}\n`);
  assert.ok(start >= 0, `docs/troubleshooting.md has "${title}"`);
  const rest = GUIDE.slice(start + title.length + 5);
  const end = rest.search(/\n## /);
  return rest.slice(0, end < 0 ? undefined : end);
}

/** The numbered steps of a section: {1: text, 2: text, ...}, each with its continuation lines joined. */
function steps(text) {
  const out = {};
  let current = null;
  for (const line of text.split('\n')) {
    const numbered = /^(\d+)\. (.*)$/.exec(line);
    if (numbered) {
      current = Number(numbered[1]);
      out[current] = numbered[2];
    } else if (current !== null && /^\s+\S/.test(line)) {
      out[current] += ` ${line.trim()}`;
    } else if (line.trim() !== '') {
      current = null;
    }
  }
  return out;
}

const DAMAGED = section('A damaged journal record');

test('v5: the procedure says the record blocks only its own plan, and the explorer check comes before the record is set aside', () => {
  assert.match(DAMAGED.replace(/\s+/g, ' '), /blocks only its own plan/);
  assert.doesNotMatch(DAMAGED, /halts all signing|signing resumes|on any wallet or chain/);
  const all = steps(DAMAGED);
  const [aside] = Object.entries(all).find(([, text]) => text.includes('set-aside')) ?? [];
  const [check] = Object.entries(all).find(([, text]) => /explorer before acting on it/.test(text)) ?? [];
  assert.ok(check, `a step checks the recorded hash on the explorer: ${JSON.stringify(all)}`);
  assert.ok(aside, `a step moves the file to set-aside: ${JSON.stringify(all)}`);
  assert.ok(Number(check) < Number(aside), 'the explorer check comes first');
  assert.match(all[check], /not verified/);
  assert.match(all[check], /reconcil/);
  assert.match(all[check], /may still be mined later/);
});

// Repair round 11: a reverted transaction is mined too, so "mined from the hot wallet" does not mean
// the payment went out. On 351acf0 step 2 said it did.
test("step 2: the transfer went out only on a successful transaction with the plan's USDT Transfer event; the credit is checked separately", () => {
  const all = steps(DAMAGED);
  const [, check] = Object.entries(all).find(([, text]) => /explorer before acting on it/.test(text)) ?? [];
  assert.ok(check, JSON.stringify(all));
  assert.doesNotMatch(check, /mined from the hot wallet, the payment went out/);
  assert.match(
    check,
    /went out only if the explorer shows the transaction succeeded \(status success, not reverted\) and a USDT `Transfer` event from the hot wallet to the plan's deposit address for the plan's amount/,
  );
  // Repair round 12: `topup_status` answers a damaged plan with PLAN_CORRUPT at once, so it cannot
  // confirm the credit; the exchange's deposit history does. On a82c99d step 2 pointed to topup_status.
  assert.doesNotMatch(check, /reconciles it with `topup_status`/);
  assert.match(
    check,
    /Whether the exchange credited it is checked separately[^.]*exchange's deposit history \(its website, or its deposit list\)/,
  );
  assert.match(check, /A reverted transaction moved no USDT for that nonce/);
});

test('H2 (kept): "Cancel it" ends the approved transfer only once the cancellation is mined', () => {
  const unblock = section('Unblocking a held wallet');
  assert.match(unblock, /Cancel it\.\*\*[^]*once (that|the) (transaction|cancellation) is mined/i);
});

test('v5: the PLAN_CORRUPT answer and the journal warning point to the explorer check and the troubleshooting section', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { plan } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
  fs.writeFileSync(path.join(session.app.journal.plansDir, `${DAMAGED_ID}.json`), '{ not json');
  const sent = (await confirm(session, plan.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  const corrupt = body(await session.call('topup_status', { planId: DAMAGED_ID }));
  assert.equal(corrupt.error, 'PLAN_CORRUPT', JSON.stringify(corrupt));
  for (const message of [sent.journalWarning.message, corrupt.message]) {
    assert.match(message, /check the recorded hash on the explorer before acting on it/i, message);
    assert.match(message, /docs\/troubleshooting\.md, section "A damaged journal record"/, message);
  }
  assert.match(corrupt.message, /Other plans are not affected/);
});
