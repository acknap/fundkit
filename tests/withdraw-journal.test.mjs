// Phase C, decision 7: withdrawal records live in their own `withdrawals/` directory with the same atomic,
// fsynced write as plans and transfers; a per-exchange withdrawal lock; `fundkit inspect` reads wd- ids;
// withdrawal records never appear in a top-up's or a transfer's journalWarning, nor theirs in a withdrawal's.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Journal } from '../src/journal.mjs';
import { transferWarning } from '../src/tools/transfer.mjs';
import { withdrawalWarning } from '../src/tools/withdraw.mjs';
import { inspectWithdrawal, isWithdrawalId, newWithdrawalId } from '../src/withdrawals/record.mjs';
import { body, connect } from './helpers.mjs';
import { samplePlan, sampleRecord } from './withdraw-fixtures.mjs';

const stateDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-withdraw-journal-'));

test('a withdrawal record is written to withdrawals/wd-<32 hex>.json and reads back intact', () => {
  const dir = stateDir();
  const journal = new Journal(dir);
  const id = newWithdrawalId();
  assert.match(id, /^wd-[0-9a-f]{32}$/);
  assert.ok(isWithdrawalId(id));
  assert.equal(isWithdrawalId(`tr-${id.slice(3)}`), false);
  const text = journal.saveWithdrawal(sampleRecord(id));
  assert.equal(fs.readFileSync(path.join(dir, 'withdrawals', `${id}.json`), 'utf8'), text);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'plans')), []);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'transfers')), []);
  const info = inspectWithdrawal(journal.readWithdrawal(id));
  assert.equal(info.trusted, true, JSON.stringify(info));
  assert.equal(info.record.plan.amount, '10');
  assert.equal(journal.readWithdrawal(`wd-${'0'.repeat(32)}`), null);
  assert.throws(() => journal.readWithdrawal(`tr-${id.slice(3)}`), /not a fundkit withdrawal id/);
  assert.equal(journal.listWithdrawals().length, 1);
});

test('a record whose plan no longer matches its hash, or another id, fails its checks', () => {
  const dir = stateDir();
  const journal = new Journal(dir);
  const id = newWithdrawalId();
  const plan = samplePlan(id);
  journal.saveWithdrawal(sampleRecord(id, { plan: { ...plan, amount: '1000' } }));
  const changed = inspectWithdrawal(journal.readWithdrawal(id));
  assert.equal(changed.trusted, false);
  assert.match(changed.damage.join('; '), /hash/);
  const other = newWithdrawalId();
  fs.writeFileSync(path.join(dir, 'withdrawals', `${other}.json`), JSON.stringify(sampleRecord(id)));
  assert.equal(inspectWithdrawal(journal.readWithdrawal(other)).trusted, false);
  const swapped = newWithdrawalId();
  journal.saveWithdrawal(sampleRecord(swapped, { plan: samplePlan(swapped, { hotWallet: '0x1' }) }));
  assert.equal(inspectWithdrawal(journal.readWithdrawal(swapped)).trusted, false);
  const state = newWithdrawalId();
  journal.saveWithdrawal(sampleRecord(state, { state: 'sent-maybe' }));
  assert.equal(inspectWithdrawal(journal.readWithdrawal(state)).trusted, false);
});

test('damaged and misnamed withdrawal files appear only in a withdrawal warning', async () => {
  const session = await connect();
  const { journal } = session.app;
  const withdrawals = path.join(session.app.env.FUNDKIT_STATE_DIR, 'withdrawals');
  const damagedId = newWithdrawalId();
  fs.writeFileSync(path.join(withdrawals, `${damagedId}.json`), '{"version":1,');
  fs.writeFileSync(path.join(withdrawals, 'copy.json'), JSON.stringify(sampleRecord(newWithdrawalId())));
  const warning = withdrawalWarning(journal);
  assert.deepEqual(
    warning.damagedRecords.map((entry) => entry.file).sort(),
    [`${damagedId}.json`, 'copy.json'].sort(),
  );
  assert.equal(await transferWarning(journal), null);
  const status = body(await session.call('topup_status', { planId: `tp-${'1'.repeat(32)}` }));
  assert.equal(status.journalWarning, undefined, JSON.stringify(status));
  const transfer = body(
    await session.call('exchange_transfer_status', { transferId: `tr-${'1'.repeat(32)}` }),
  );
  assert.equal(transfer.journalWarning, undefined, JSON.stringify(transfer));
  assert.doesNotMatch(JSON.stringify([status, transfer]), /wd-|withdrawals/);
  await session.close();
});

test('a damaged plan or transfer record never appears in a withdrawal warning', () => {
  const dir = stateDir();
  const journal = new Journal(dir);
  fs.writeFileSync(path.join(dir, 'plans', `tp-${'2'.repeat(32)}.json`), 'not json');
  fs.writeFileSync(path.join(dir, 'transfers', `tr-${'2'.repeat(32)}.json`), 'not json');
  assert.equal(withdrawalWarning(journal), null);
});

test('one withdrawal at a time per exchange; a withdrawal id lock excludes a second holder', () => {
  const journal = new Journal(stateDir());
  const release = journal.withdrawalExchangeLock('okx');
  assert.equal(typeof release, 'function');
  assert.equal(journal.withdrawalExchangeLock('okx'), null);
  const other = journal.withdrawalExchangeLock('gate');
  assert.equal(typeof other, 'function');
  other();
  release();
  const again = journal.withdrawalExchangeLock('okx');
  assert.equal(typeof again, 'function');
  again();
  assert.throws(() => journal.withdrawalExchangeLock('nowhere'), /exchange/);
  // The transfer lock of the same exchange is a different lock.
  const transfer = journal.transferLock('okx');
  const withdrawal = journal.withdrawalExchangeLock('okx');
  assert.equal(typeof withdrawal, 'function');
  transfer();
  withdrawal();
  const id = newWithdrawalId();
  const own = journal.withdrawalLock(id);
  assert.equal(typeof own, 'function');
  assert.equal(journal.withdrawalLock(id), null);
  own();
  assert.throws(() => journal.withdrawalLock('wd-1'), /withdrawal id/);
});

test('fundkit inspect wd-... prints the withdrawal record (read-only)', () => {
  const dir = stateDir();
  const journal = new Journal(dir);
  const id = newWithdrawalId();
  journal.saveWithdrawal(
    sampleRecord(id, { state: 'pending', outcome: { state: 'pending', exchangeId: '42' } }),
  );
  const out = execFileSync(process.execPath, ['bin/fundkit.mjs', 'inspect', id], {
    env: { ...process.env, FUNDKIT_STATE_DIR: dir },
    encoding: 'utf8',
  });
  const report = JSON.parse(out);
  assert.equal(report.withdrawalId, id);
  assert.equal(report.intact, true);
  assert.equal(report.record.state, 'pending');
  assert.equal(report.record.plan.amount, '10');
  fs.writeFileSync(path.join(dir, 'withdrawals', `${id}.json`), '{');
  let damaged;
  try {
    execFileSync(process.execPath, ['bin/fundkit.mjs', 'inspect', id], {
      env: { ...process.env, FUNDKIT_STATE_DIR: dir },
      encoding: 'utf8',
    });
  } catch (error) {
    damaged = error;
  }
  assert.equal(damaged.status, 3);
  assert.equal(JSON.parse(damaged.stdout).intact, false);
  let missing;
  try {
    execFileSync(process.execPath, ['bin/fundkit.mjs', 'inspect', `wd-${'f'.repeat(32)}`], {
      env: { ...process.env, FUNDKIT_STATE_DIR: dir },
      encoding: 'utf8',
    });
  } catch (error) {
    missing = error;
  }
  assert.equal(missing.status, 2);
  assert.equal(JSON.parse(missing.stdout).error, 'WITHDRAWAL_UNKNOWN');
});
