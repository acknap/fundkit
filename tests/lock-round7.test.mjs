// Repair round 7, X2: a lock whose pid now belongs to an unrelated process. A lock file names its
// owner's pid and, since this round, that process's start time (Linux: /proc/<pid>/stat field 22),
// so a pid reused by another process is recognised as stale and the lock reclaimed. A lock without
// a start time (written by fundkit up to 670d068) whose pid is alive cannot be told apart from a
// live owner, so it is respected, and WALLET_BUSY names the lock file and its pid and points to the
// procedure "A wallet lock that will not clear" (docs/troubleshooting.md). On 670d068 such a lock blocked with
// "another confirmation is signing or broadcasting ... right now" and no procedure.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Journal } from '../src/journal.mjs';
import { TEST_KEY_ADDRESS } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const GUIDE = fileURLToPath(new URL('../docs/troubleshooting.md', import.meta.url));
const NONCE = 'a'.repeat(32);

/** A live process unrelated to fundkit (killed after the test). */
async function unrelatedProcess(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await new Promise((resolve) => child.on('spawn', resolve));
  t.after(() => child.kill('SIGKILL'));
  return child.pid;
}

/** The start time of `pid` in clock ticks since boot (/proc/<pid>/stat field 22). */
function startTicks(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}

const walletLockFile = (stateDir, chainId) =>
  path.join(stateDir, 'locks', `wallet-${chainId}-${TEST_KEY_ADDRESS.toLowerCase()}.lock`);

test('X2: a lock naming a live pid whose start time is not the recorded one is reclaimed; the real owner is respected', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-lock-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const journal = new Journal(stateDir);
  const pid = await unrelatedProcess(t);
  const real = startTicks(pid);
  const lockFile = walletLockFile(stateDir, 56);
  // The lock as its owner wrote it, then the owner died and `pid` was reused by another process.
  fs.writeFileSync(lockFile, `${pid} ${NONCE} ${BigInt(real) - 1n}\n`);
  const release = journal.walletLock(56, TEST_KEY_ADDRESS);
  assert.ok(release, 'the lock of a reused pid is reclaimed');
  assert.equal(
    fs.readFileSync(lockFile, 'utf8'),
    `${process.pid} ${fs.readFileSync(lockFile, 'utf8').split(' ')[1]} ${startTicks(process.pid)}\n`,
    'this process now owns it, with its own start time',
  );
  release();
  // The same pid with its real start time is a live owner: respected.
  fs.writeFileSync(lockFile, `${pid} ${NONCE} ${real}\n`);
  assert.equal(journal.walletLock(56, TEST_KEY_ADDRESS), null);
  assert.deepEqual(journal.walletLockHolder(56, TEST_KEY_ADDRESS), {
    file: lockFile,
    pid,
    startTimeRecorded: true,
  });
});

test('X2: confirm with a wallet lock of a reused pid signs; with a lock that cannot be told apart, WALLET_BUSY points to the procedure, which frees it', async (t) => {
  const readme = fs.readFileSync(GUIDE, 'utf8');
  const heading = '\n## A wallet lock that will not clear\n';
  assert.ok(readme.includes(heading), 'troubleshooting section');
  const section = readme.slice(readme.indexOf(heading), readme.indexOf('\n## ', readme.indexOf(heading) + 1));
  assert.match(section, /locks\/wallet-<chain id>-<wallet address>\.lock/);
  assert.match(section, /ps -p/);

  const w = await world(t);
  const session = await w.open({ walletLockWaitMs: 300 });
  const pid = await unrelatedProcess(t);
  const lockFile = walletLockFile(w.stateDir, 56);
  // (a) A lock written by this version for a process that died; its pid now runs something else.
  const first = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  fs.writeFileSync(lockFile, `${pid} ${NONCE} ${BigInt(startTicks(pid)) + 7n}\n`);
  const sent = (await confirm(session, first.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  // (b) A lock without a start time (fundkit up to 670d068) naming a live unrelated pid.
  const second = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  fs.writeFileSync(lockFile, `${pid} ${NONCE}\n`);
  const busy = (await confirm(session, second.planId)).answer;
  assert.equal(busy.error, 'WALLET_BUSY', JSON.stringify(busy));
  assert.equal(busy.nothingSent, true);
  assert.match(busy.message, new RegExp(`process ${pid}`));
  assert.ok(busy.message.includes(lockFile), busy.message);
  assert.match(busy.message, /A wallet lock that will not clear/);
  assert.match(busy.unblock, /docs\/troubleshooting\.md, section "A wallet lock that will not clear"/);
  assert.doesNotMatch(busy.message, /right now/);
  // The owner follows the procedure: the pid is not fundkit, so the lock file is removed.
  fs.rmSync(lockFile);
  const after = (await confirm(session, second.planId)).answer;
  assert.equal(after.status, 'sent', JSON.stringify(after));
  assert.equal((await w.outgoing()).length, 2);
});
