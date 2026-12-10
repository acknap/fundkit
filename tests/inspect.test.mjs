// Repair round 7, F8: the owner's procedures (spec v3: docs/troubleshooting.md) never tell the owner to publish bytes fundkit has not verified.
// - The damaged-record procedure ("A damaged journal record halts all signing") has no publish or
//   submit instruction at all. On 670d068 its step 2 let the owner submit a damaged record's
//   `tx.raw`.
// - Resubmission ("Unblocking a held wallet") is allowed only for a record fundkit itself reports as
//   intact, read with the read-only command `fundkit inspect <planId>`, which prints the verified
//   signer, chain, nonce, token, recipient and amount (and the signed bytes) for an intact record,
//   and for a damaged record only the damage, never the signed bytes. 670d068 had no such command.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NETWORKS } from '../src/networks.mjs';
import { TEST_KEY_ADDRESS } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const GUIDE = fileURLToPath(new URL('../docs/troubleshooting.md', import.meta.url));
const BIN = fileURLToPath(new URL('../bin/fundkit.mjs', import.meta.url));

/** The section under `heading`, through the next heading of its level (or the end). */
function section(guide, heading) {
  const start = guide.indexOf(`\n${heading}\n`);
  assert.ok(start >= 0, `docs/troubleshooting.md section ${heading}`);
  const end = guide.indexOf('\n## ', start + heading.length + 1);
  return guide.slice(start, end < 0 ? undefined : end);
}

function inspect(stateDir, planId) {
  const run = spawnSync(process.execPath, [BIN, 'inspect', planId], {
    env: { PATH: process.env.PATH, FUNDKIT_STATE_DIR: stateDir },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return {
    code: run.status,
    out: run.stdout,
    err: run.stderr,
    report: run.stdout ? JSON.parse(run.stdout) : null,
  };
}

test('F8: the damaged-record procedure in docs/troubleshooting.md contains no publish or submit instruction', () => {
  const readme = fs.readFileSync(GUIDE, 'utf8');
  const damaged = section(readme, '## A damaged journal record');
  assert.match(damaged, /never publishes anything from it/i);
  // Apart from that prohibition, no word of publishing, submitting or sending signed bytes.
  const instructions = damaged.replace(/never publishes anything from it/gi, '');
  for (const words of [
    /cast publish/i,
    /publish/i,
    /submit/i,
    /broadcast transaction/i,
    /tx\.raw/,
    /re-?send/i,
  ]) {
    assert.doesNotMatch(instructions, words, `the damaged-record section says ${words}`);
  }
  const unblock = section(readme, '## Unblocking a held wallet');
  assert.match(unblock, /fundkit inspect <planId>/);
  assert.match(unblock, /"intact": true/);
  assert.match(unblock, /only/i);
});

test('F8: `fundkit inspect` shows the verified fields and the signed bytes of an intact record only; a damaged one shows its damage and no bytes', async (t) => {
  const w = await world(t, { broadcastFault: 'swallow' });
  const session = await w.open();
  const plan = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const unknown = (await confirm(session, plan.planId)).answer;
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  const file = path.join(w.stateDir, 'plans', `${plan.planId}.json`);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));

  const intact = inspect(w.stateDir, plan.planId);
  assert.equal(intact.code, 0, intact.err);
  assert.equal(intact.report.intact, true, intact.out);
  assert.deepEqual(intact.report.verified, {
    planId: plan.planId,
    state: 'unknown',
    signer: TEST_KEY_ADDRESS,
    network: 'bsc',
    chainId: 56,
    nonce: 0,
    token: NETWORKS.bsc.usdt,
    recipient: plan.depositAddress.address,
    amount: '1',
    amountUnits: plan.amountUnits,
    txHash: unknown.txHash,
  });
  assert.equal(intact.report.signedTransaction, record.tx.raw);

  // Damaged: the reservation names another nonce. No signed bytes, only the damage.
  fs.writeFileSync(
    file,
    `${JSON.stringify({ ...record, nonceReservation: { ...record.nonceReservation, nonce: 3 } }, null, 2)}\n`,
  );
  const damaged = inspect(w.stateDir, plan.planId);
  assert.equal(damaged.code, 3, damaged.err);
  assert.equal(damaged.report.intact, false);
  assert.match(damaged.report.damage, /nonceReservation/);
  assert.equal(Object.hasOwn(damaged.report, 'signedTransaction'), false);
  assert.equal(damaged.out.includes(record.tx.raw.slice(2, 66)), false, 'no signed bytes printed');
  assert.match(damaged.report.note, /never publish/i);

  // An unknown plan id, or no argument.
  assert.equal(inspect(w.stateDir, `tp-${'0'.repeat(32)}`).code, 2);
  assert.equal(inspect(w.stateDir, 'not-a-plan').code, 2);
});
