// A child process for tests/lock.test.mjs: takes and releases one plan's lock in a loop until a
// deadline and records any moment where it holds the lock while another holder exists. With
// `dieRate`, it sometimes exits while holding the lock, leaving a stale lock for the others.
// Prints one JSON line: {acquired, violations, errors, died}.

import fs from 'node:fs';
import path from 'node:path';
import { Journal } from '../src/journal.mjs';

const [stateDir, planId, deadlineText, dieRateText] = process.argv.slice(2);
const deadline = Number(deadlineText);
const dieRate = Number(dieRateText);
const journal = new Journal(stateDir);
const holder = path.join(stateDir, 'holder');
const pause = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => Atomics.wait(pause, 0, 0, ms);

let acquired = 0;
let violations = 0;
let errors = 0;
const report = (died) => process.stdout.write(`${JSON.stringify({ acquired, violations, errors, died })}\n`);

while (Date.now() < deadline) {
  let release;
  try {
    release = journal.lock(planId);
  } catch {
    // A lock that throws under contention is a failure too; count it and keep contending.
    errors += 1;
    continue;
  }
  if (!release) {
    sleep(Math.random() < 0.5 ? 0 : 1);
    continue;
  }
  acquired += 1;
  let mine = false;
  try {
    fs.closeSync(fs.openSync(holder, 'wx'));
    mine = true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    violations += 1;
  }
  if (Math.random() < 0.3) sleep(1);
  if (mine) fs.rmSync(holder, { force: true });
  if (Math.random() < dieRate) {
    // Die while holding the lock: the lock file stays behind, owned by a dead process.
    report(true);
    process.exit(0);
  }
  release();
}
report(false);
