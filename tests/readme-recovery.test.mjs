// Repair round 9, H2: the README's procedure for a damaged journal record lets the owner set the
// record aside only once the explorer shows a mined transaction from the hot wallet with that
// record's nonce on that chain (the recorded transaction itself, or a replacement or cancellation the
// owner sent). Equal pending and latest nonces and a wallet history without the transfer leave the
// case unresolved: the signed payment can still be broadcast and mined later (the arbiter observed
// nonces 0/0 and zero transfers, then the original hash mined). On 8635090 step 2 accepted exactly
// that ("its pending and latest nonce are equal ... and sent this plan's transfer or not") before
// step 3 set the record aside. The JOURNAL_DAMAGED and PLAN_CORRUPT answers now state the condition.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const DAMAGED_ID = `tp-${'d'.repeat(32)}`;

/** The paragraph that starts with the bold heading `title`, through the next bold heading. */
function section(title) {
  const start = README.indexOf(`**${title}.**`);
  assert.ok(start >= 0, `the README has "${title}"`);
  const rest = README.slice(start + title.length + 5);
  const end = rest.search(/\n\*\*[A-Z]/);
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
      // A line that is neither numbered nor indented ends the list (a blank line does not).
      current = null;
    }
  }
  return out;
}

const HALT = section('A damaged journal record halts all signing');

test('H2: the set-aside step is conditioned on a mined transaction with that nonce on that chain', () => {
  const all = steps(HALT);
  const [number, setAside] = Object.entries(all).find(([, text]) => text.includes('set-aside')) ?? [];
  assert.ok(setAside, `a step moves the file to set-aside: ${JSON.stringify(all)}`);
  // The set-aside step itself states its condition, and it is a mined transaction with that nonce.
  assert.match(setAside, /^Only once\b/, setAside);
  assert.match(setAside, /mined transaction/, setAside);
  assert.match(setAside, /nonce/, setAside);
  // An earlier step establishes it: which transaction used that nonce (the recorded one, or the
  // owner's replacement or cancellation), as the explorer shows it mined.
  const earlier = Object.entries(all)
    .filter(([n]) => Number(n) < Number(number))
    .map(([, text]) => text)
    .join(' ');
  assert.match(earlier, /which transaction used/i, earlier);
  assert.match(earlier, /replacement or cancellation/i, earlier);
  // If the recorded transaction itself was mined, it is reconciled before signing resumes.
  assert.match(HALT, /reconcil(e|ing)/i);
});

test('H2: no condition rests only on equal pending and latest nonces or an empty wallet history', () => {
  const sentences = HALT.replace(/\s+/g, ' ').split(/(?<=[.:])\s(?=[A-Z0-9])/);
  const nonceSentences = sentences.filter((s) => /pending and latest nonce/i.test(s));
  assert.ok(nonceSentences.length > 0, 'the section addresses equal nonces');
  for (const sentence of nonceSentences) {
    // Every mention says that it does not resolve the case.
    assert.match(sentence, /\bdo(es)? not (resolve|prove)\b/, sentence);
  }
  // The 8635090 wording that accepted equal nonces and the wallet history as the check is gone.
  assert.doesNotMatch(HALT, /its pending and latest nonce are equal\)/);
  assert.doesNotMatch(HALT, /sent this plan's transfer \(its amount to its deposit address\) or not/);
  // "Cancel it" ends the approved transfer only once the cancellation is mined.
  const unblock = section('Unblocking a held wallet');
  assert.match(unblock, /Cancel it\.\*\*[^]*once (that|the) (transaction|cancellation) is mined/i);
});

test('H2: the JOURNAL_DAMAGED and PLAN_CORRUPT answers point to the mined-transaction condition', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { plan } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
  fs.writeFileSync(path.join(session.app.journal.plansDir, `${DAMAGED_ID}.json`), '{ not json');
  const held = (await confirm(session, plan.planId)).answer;
  assert.equal(held.error, 'JOURNAL_DAMAGED', JSON.stringify(held));
  const corrupt = body(await session.call('topup_status', { planId: DAMAGED_ID }));
  assert.equal(corrupt.error, 'PLAN_CORRUPT', JSON.stringify(corrupt));
  for (const answer of [held, corrupt]) {
    assert.match(answer.message, /set a damaged record aside only once/i, answer.message);
    assert.match(
      answer.message,
      /mined transaction from the hot wallet with that record's nonce/,
      answer.message,
    );
    assert.match(answer.message, /equal pending and latest nonces do not prove/i, answer.message);
  }
  assert.equal((await w.outgoing()).length, 0, 'no transfer');
});
