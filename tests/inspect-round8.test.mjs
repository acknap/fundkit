// Repair round 8:
// - G5: `fundkit inspect` and `topup_status` agree on a damaged record. On c6ff89f, for a record
//   whose only damage is `tx.raw`, inspect said "nothing in it is verified" and printed neither
//   `possiblySent` nor the verified plan fields, while topup_status reported `possiblySent: true`
//   and seven verified plan fields. Now the CLI report carries `possiblySent: true`, the same
//   `verified`, `damage` and `damagedFields` as status, the hash labelled as journaled and
//   unverified, still exits 3 and still never prints signed bytes; its note says the verified fields
//   describe the intended payment, not proof of what was executed.
// - `fundkit inspect` is read-only: it never creates the state, plans or locks directory. On
//   c6ff89f it created both under an unused FUNDKIT_STATE_DIR.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const BIN = fileURLToPath(new URL('../bin/fundkit.mjs', import.meta.url));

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

test('G5: for a record with only tx.raw damaged, `fundkit inspect` and topup_status agree on possiblySent, verified fields and damage', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const plan = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const sent = (await confirm(session, plan.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  const file = path.join(w.stateDir, 'plans', `${plan.planId}.json`);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  // Only the signed bytes are damaged: their last byte changed.
  const raw = record.tx.raw;
  const damagedRaw = `${raw.slice(0, -2)}${raw.slice(-2) === '00' ? '01' : '00'}`;
  fs.writeFileSync(
    file,
    `${JSON.stringify({ ...record, tx: { ...record.tx, raw: damagedRaw } }, null, 2)}\n`,
  );

  const status = body(await session.call('topup_status', { planId: plan.planId }));
  assert.equal(status.error, 'PLAN_CORRUPT', JSON.stringify(status));
  assert.equal(status.possiblySent, true);
  assert.equal(Object.keys(status.verified).length, 7, JSON.stringify(status.verified));
  assert.ok(
    status.damagedFields.every((entry) => entry.field.startsWith('tx')),
    JSON.stringify(status),
  );

  const cli = inspect(w.stateDir, plan.planId);
  assert.equal(cli.code, 3, cli.err);
  const { report } = cli;
  assert.equal(report.intact, false);
  assert.equal(report.possiblySent, true, cli.out);
  assert.deepEqual(report.verified, status.verified, 'the same verified fields as topup_status');
  assert.equal(report.damage, status.damage);
  assert.deepEqual(report.damagedFields, status.damagedFields);
  assert.equal(report.journalState, status.journalState);
  // The hash as journaled, labelled unverified, as topup_status labels it.
  assert.equal(report.recordedTxHash, status.txHash);
  assert.equal(report.recordedTxHash, sent.txHash);
  assert.equal(report.recordedTxHashSource, status.txHashSource);
  assert.match(report.recordedTxHashSource, /as journaled/);
  assert.match(report.recordedTxHashSource, /not verified/);
  // The note: possibly sent; the verified fields are the intended payment, not proof of execution.
  assert.doesNotMatch(report.note, /nothing in it is verified/i);
  assert.match(report.note, /possibly sent/i);
  assert.match(report.note, /not proof/i);
  assert.match(report.note, /never publish/i);
  // Never the signed bytes, damaged or original.
  assert.equal(Object.hasOwn(report, 'signedTransaction'), false);
  for (const bytes of [raw, damagedRaw]) {
    assert.equal(cli.out.includes(bytes.slice(2, 66)), false, 'no signed bytes printed');
    assert.equal(cli.out.includes(bytes.slice(-64)), false, 'no signed bytes printed');
  }
});

test('`fundkit inspect` never creates state directories (read-only)', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-inspect-'));
  try {
    const id = `tp-${'0'.repeat(32)}`;
    // An unused FUNDKIT_STATE_DIR that does not exist.
    const missing = path.join(base, 'unused');
    const none = inspect(missing, id);
    assert.equal(none.code, 2, none.err);
    assert.equal(none.report.error, 'PLAN_UNKNOWN');
    assert.equal(fs.existsSync(missing), false, 'the state directory was not created');
    // An existing, empty one: no plans/ or locks/ inside it.
    const empty = path.join(base, 'empty');
    fs.mkdirSync(empty);
    const nothing = inspect(empty, id);
    assert.equal(nothing.code, 2, nothing.err);
    assert.equal(nothing.report.error, 'PLAN_UNKNOWN');
    assert.deepEqual(fs.readdirSync(empty), [], 'no plans/ or locks/ created');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
