// Review finding 3: the per-plan lock is exclusive between OS processes, including while stale
// locks of dead processes are reclaimed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Journal } from '../src/journal.mjs';
import { DEPOSIT_ADDRESS } from './fakes.mjs';
import { prepare, world } from './world.mjs';

const WORKER = fileURLToPath(new URL('./lock-worker.mjs', import.meta.url));
const PLAN = `tp-${'5'.repeat(32)}`;

function runWorker(stateDir, deadline, dieRate) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, stateDir, PLAN, String(deadline), String(dieRate)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`lock worker exited ${code}: ${err}`));
      return resolve(JSON.parse(out.trim()));
    });
  });
}

/** `slots` workers in parallel until the deadline; a worker that died holding the lock is replaced. */
async function stress({ slots, seconds, dieRate }) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-lock-'));
  const deadline = Date.now() + seconds * 1000;
  const totals = { acquired: 0, violations: 0, errors: 0, died: 0, workers: 0 };
  const slot = async () => {
    while (Date.now() < deadline - 200) {
      const result = await runWorker(stateDir, deadline, dieRate);
      totals.workers += 1;
      totals.acquired += result.acquired;
      totals.violations += result.violations;
      totals.errors += result.errors;
      if (!result.died) break;
      totals.died += 1;
    }
  };
  await Promise.all(Array.from({ length: slots }, slot));
  fs.rmSync(stateDir, { recursive: true, force: true });
  return totals;
}

test('plan lock: six processes contending for a few seconds never hold it at the same time', async (t) => {
  const totals = await stress({ slots: 6, seconds: 3, dieRate: 0 });
  t.diagnostic(JSON.stringify(totals));
  assert.equal(totals.violations, 0, JSON.stringify(totals));
  assert.equal(totals.errors, 0, JSON.stringify(totals));
  assert.ok(
    totals.acquired > 100,
    `the lock was taken often enough to mean something: ${JSON.stringify(totals)}`,
  );
});

test('plan lock: stale locks of dead processes are reclaimed without ever two holders', async (t) => {
  const totals = await stress({ slots: 6, seconds: 4, dieRate: 0.02 });
  t.diagnostic(JSON.stringify(totals));
  assert.equal(totals.violations, 0, JSON.stringify(totals));
  assert.equal(totals.errors, 0, JSON.stringify(totals));
  assert.ok(totals.died >= 3, `processes died holding the lock: ${JSON.stringify(totals)}`);
  assert.ok(totals.acquired > 100, JSON.stringify(totals));
});

/** The pid of a process that has exited. */
async function deadPid() {
  const child = spawn(process.execPath, ['-e', '0']);
  await new Promise((resolve) => child.on('exit', resolve));
  return child.pid;
}

test('plan lock: a stale lock, a malformed lock and a stale reclaim marker are all taken over', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-lock-'));
  const journal = new Journal(stateDir);
  const lockFile = path.join(stateDir, 'plans', `${PLAN}.json.lock`);
  const dead = await deadPid();
  const nonce = 'a'.repeat(32);
  // A lock of a dead process, and the marker of a reclaimer that died while reclaiming it.
  fs.writeFileSync(lockFile, `${dead} ${nonce}\n`);
  fs.writeFileSync(`${lockFile}.reclaim-${nonce}`, `${dead} ${'b'.repeat(32)}\n`);
  let release = null;
  for (let i = 0; i < 3 && !release; i += 1) release = journal.lock(PLAN);
  assert.ok(release, 'the stale lock is taken over');
  // Repair round 7 (X2): the owner text also carries the process start time where /proc has it.
  assert.match(fs.readFileSync(lockFile, 'utf8'), new RegExp(`^${process.pid} [0-9a-f]{32}( \\d+)?\\n$`));
  assert.equal(fs.existsSync(`${lockFile}.reclaim-${nonce}`), false, 'the dead marker is gone');
  assert.equal(journal.lock(PLAN), null, 'held now');
  release();
  // An empty lock file (what the previous version could leave behind) is stale too.
  fs.writeFileSync(lockFile, '');
  const again = journal.lock(PLAN);
  assert.ok(again);
  again();
  // A live other process's lock is respected.
  fs.writeFileSync(lockFile, `${process.ppid} ${nonce}\n`);
  assert.equal(journal.lock(PLAN), null);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('two OS processes confirming the same plan at once send exactly one transfer', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { answer } = await prepare(session, { exchange: 'binance', amount: '2' });
  assert.equal(answer.status, 'planned', JSON.stringify(answer));
  const worker = fileURLToPath(new URL('./confirm-worker.mjs', import.meta.url));
  const startAt = Date.now() + 4000;
  const run = () =>
    new Promise((resolve, reject) => {
      const config = JSON.stringify({ env: w.env, token: w.token, planId: answer.plan.planId, delayMs: 300 });
      const child = spawn(process.execPath, [worker, config, String(startAt)], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => {
        out += chunk;
      });
      child.stderr.on('data', (chunk) => {
        err += chunk;
      });
      child.on('exit', (code) =>
        code === 0 ? resolve(JSON.parse(out.trim())) : reject(new Error(`confirm worker ${code}: ${err}`)),
      );
    });
  const answers = await Promise.all([run(), run()]);
  const sent = answers.filter((a) => a.status === 'sent' && !a.already);
  assert.equal(sent.length, 1, JSON.stringify(answers));
  const other = answers.find((a) => a !== sent[0]);
  assert.ok(
    other.error === 'CONFIRM_IN_PROGRESS' || (other.already === true && other.txHash === sent[0].txHash),
    JSON.stringify(other),
  );
  const transfers = await w.outgoing();
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].args.to, DEPOSIT_ADDRESS);
  assert.equal(await w.hotTxCount(), 1);
});
