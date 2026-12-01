// The persisted journal of top-up plans: one JSON file per plan under FUNDKIT_STATE_DIR/plans.
//
// Every write is atomic (temporary file, fsync, rename, fsync of the directory). On confirm the
// signed transaction and its hash are written here before the broadcast, so a plan is broadcast
// at most once across repeated confirms, restarts and timeouts. A confirm holds an exclusive
// lock file for the plan while it runs.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codedError } from './errors.mjs';
import { isPlanId } from './plan.mjs';

/** FUNDKIT_STATE_DIR, else ${XDG_STATE_HOME:-$HOME/.local/state}/fundkit/v2. */
export function defaultStateDir(env = process.env) {
  if (env.FUNDKIT_STATE_DIR) return env.FUNDKIT_STATE_DIR;
  const base = env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state');
  return path.join(base, 'fundkit', 'v2');
}

function fsyncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Lock files held by this process (shared by every Journal instance in it). */
const HELD = new Set();

export class Journal {
  #dir;

  constructor(stateDir) {
    this.#dir = path.join(stateDir, 'plans');
    fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
  }

  #file(id) {
    if (!isPlanId(id)) throw codedError('PLAN_UNKNOWN', 'that is not a fundkit plan id');
    return path.join(this.#dir, `${id}.json`);
  }

  load(id) {
    let text;
    try {
      text = fs.readFileSync(this.#file(id), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    return JSON.parse(text);
  }

  /** Write the record atomically and durably. */
  save(record) {
    const file = this.#file(record.plan.planId);
    const temp = `${file}.tmp-${crypto.randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify({ ...record, updatedAt: new Date().toISOString() }, null, 2)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
    fsyncDir(this.#dir);
  }

  /**
   * Take the plan's exclusive lock, or return null when another confirm holds it. A lock left by a
   * process that no longer runs is taken over.
   */
  lock(id) {
    const lockFile = `${this.#file(id)}.lock`;
    if (HELD.has(lockFile)) return null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = fs.openSync(lockFile, 'wx', 0o600);
        fs.writeSync(fd, String(process.pid));
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        HELD.add(lockFile);
        return () => {
          HELD.delete(lockFile);
          fs.rmSync(lockFile, { force: true });
        };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const owner = Number.parseInt(fs.readFileSync(lockFile, 'utf8'), 10);
        // A live other process holds it; a lock of this process not in HELD, or of a dead one, is stale.
        if (owner !== process.pid && pidAlive(owner)) return null;
        fs.rmSync(lockFile, { force: true });
      }
    }
    return null;
  }
}
