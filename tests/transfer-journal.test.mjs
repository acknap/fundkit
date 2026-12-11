// Phase B, decision 5: transfer records live in their own `transfers/` directory with the same atomic,
// fsynced write as plans; a per-exchange lock; `fundkit inspect` reads transfer ids; transfer and top-up
// records never appear in each other's warnings.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Journal } from '../src/journal.mjs';
import { inspectTransfer, isTransferId, newTransferId } from '../src/transfers/record.mjs';
import { transferWarning } from '../src/tools/transfer.mjs';
import { body, connect } from './helpers.mjs';

const stateDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-transfer-journal-'));

function transferRecord(transferId, extra = {}) {
  return {
    version: 1,
    kind: 'transfer',
    transferId,
    exchange: 'bybit',
    mode: 'uta',
    direction: 'to_trading',
    from: 'FUND',
    to: 'UNIFIED',
    amount: '1.5',
    clientId: '0b7f1c6e-2d3a-4c5b-9e8f-0a1b2c3d4e5f',
    createdAt: new Date().toISOString(),
    origin: null,
    state: 'journaled',
    ...extra,
  };
}

test('a transfer record is written to transfers/tr-<32 hex>.json and reads back intact', async () => {
  const dir = stateDir();
  const journal = new Journal(dir);
  const id = newTransferId();
  assert.match(id, /^tr-[0-9a-f]{32}$/);
  assert.ok(isTransferId(id));
  assert.equal(isTransferId('tp-' + id.slice(3)), false);
  const text = journal.saveTransfer(transferRecord(id));
  assert.equal(fs.readFileSync(path.join(dir, 'transfers', `${id}.json`), 'utf8'), text);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'plans')), []);
  const info = inspectTransfer(journal.readTransfer(id));
  assert.equal(info.trusted, true);
  assert.equal(info.record.amount, '1.5');
  assert.equal(journal.readTransfer(`tr-${'0'.repeat(32)}`), null);
  assert.throws(() => journal.readTransfer('tp-' + id.slice(3)), /not a fundkit transfer id/);
});

test('damaged and misnamed transfer files are reported for transfers only, never in a top-up journalWarning', async () => {
  const session = await connect();
  const { journal } = session.app;
  const transfers = path.join(session.app.env.FUNDKIT_STATE_DIR, 'transfers');
  const damagedId = newTransferId();
  fs.writeFileSync(path.join(transfers, `${damagedId}.json`), '{"version":1,');
  fs.writeFileSync(path.join(transfers, 'copy.json'), JSON.stringify(transferRecord(newTransferId())));
  const wrongId = newTransferId();
  journal.saveTransfer(transferRecord(wrongId, { amount: 'lots' }));
  const warning = await transferWarning(journal);
  assert.deepEqual(
    warning.damagedRecords.map((entry) => entry.file).sort(),
    [`${damagedId}.json`, `${wrongId}.json`, 'copy.json'].sort(),
  );
  // A top-up tool never mentions them.
  const status = body(await session.call('topup_status', { planId: `tp-${'1'.repeat(32)}` }));
  assert.equal(status.journalWarning, undefined, JSON.stringify(status));
  assert.doesNotMatch(JSON.stringify(status), /tr-|transfers/);
  await session.close();
});

test('a damaged plan record never appears in a transfer warning', async () => {
  const dir = stateDir();
  const journal = new Journal(dir);
  fs.writeFileSync(path.join(dir, 'plans', `tp-${'2'.repeat(32)}.json`), 'not json');
  assert.equal(await transferWarning(journal), null);
});

test('one transfer at a time per exchange: a second lock holder is refused, another exchange is not', () => {
  const journal = new Journal(stateDir());
  const release = journal.transferLock('okx');
  assert.equal(typeof release, 'function');
  assert.equal(journal.transferLock('okx'), null);
  const other = journal.transferLock('gate');
  assert.equal(typeof other, 'function');
  other();
  release();
  const again = journal.transferLock('okx');
  assert.equal(typeof again, 'function');
  again();
  assert.throws(() => journal.transferLock('nowhere'), /exchange/);
});

test('fundkit inspect tr-... prints the transfer record (read-only)', () => {
  const dir = stateDir();
  const journal = new Journal(dir);
  const id = newTransferId();
  journal.saveTransfer(
    transferRecord(id, { state: 'done', outcome: { state: 'done', exchangeId: '42', checkedAt: 'x' } }),
  );
  const out = execFileSync(process.execPath, ['bin/fundkit.mjs', 'inspect', id], {
    env: { ...process.env, FUNDKIT_STATE_DIR: dir },
    encoding: 'utf8',
  });
  const report = JSON.parse(out);
  assert.equal(report.transferId, id);
  assert.equal(report.intact, true);
  assert.equal(report.record.state, 'done');
  assert.equal(report.record.amount, '1.5');
  let missing;
  try {
    execFileSync(process.execPath, ['bin/fundkit.mjs', 'inspect', `tr-${'f'.repeat(32)}`], {
      env: { ...process.env, FUNDKIT_STATE_DIR: dir },
      encoding: 'utf8',
    });
  } catch (error) {
    missing = error;
  }
  assert.equal(missing.status, 2);
  assert.equal(JSON.parse(missing.stdout).error, 'TRANSFER_UNKNOWN');
});
