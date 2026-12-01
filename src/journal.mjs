// The persisted journal of top-up plans: one JSON file per plan under FUNDKIT_STATE_DIR/plans.
//
// Every write is atomic (temporary file, fsync, rename, fsync of the directory). On confirm the
// signed transaction and its hash are written here before the broadcast, so a plan is broadcast
// at most once across repeated confirms, restarts and timeouts. A confirm holds an exclusive
// lock file for the plan while it runs (exclusive between processes; see Journal#lock), and the
// hot wallet's lock for the chain from the nonce choice through the broadcast attempt
// (Journal#walletLock, under FUNDKIT_STATE_DIR/locks).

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
const OWNER = /^(\d+) ([0-9a-f]{32})\n$/;
const LOCK_ATTEMPTS = 8;

/**
 * Create `target` holding `text`, only if it does not exist. The text is written to a private
 * temporary file first and then hard-linked to `target`, so `target` appears atomically with its
 * full content: an owner is never observable as an empty or partial file. True when created.
 */
function linkExclusive(target, text) {
  const temp = `${target}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
  try {
    fs.linkSync(temp, target);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** The file's text, or null when it does not exist. */
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function ownerText() {
  return `${process.pid} ${crypto.randomBytes(16).toString('hex')}\n`;
}

/**
 * Whether the owner recorded in a lock or marker text is a live process other than this one. A
 * text of this process that this process does not hold, a dead process's, or a malformed one
 * (never written by this version: every owner file appears complete) is stale.
 */
function ownerLive(text) {
  const match = OWNER.exec(text);
  if (!match) return false;
  const pid = Number(match[1]);
  return pid !== process.pid && pidAlive(pid);
}

/** A file-name-safe identity of one owner text (its nonce, or a digest of a malformed text). */
function generation(text) {
  const match = OWNER.exec(text);
  return match ? match[2] : crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);
}

/**
 * Remove `file` if it still holds exactly `seen`, the text of a stale owner. Only the process that
 * creates the reclaim marker for that owner generation may remove it, so two reclaimers never
 * both act, and a lock taken by a new owner (a different text) is never removed. A marker left by
 * a reclaimer that died is itself reclaimed the same way. Callers retry acquisition afterwards.
 */
function removeStale(file, seen) {
  const marker = `${file}.reclaim-${generation(seen)}`;
  if (!linkExclusive(marker, ownerText())) {
    const reclaimer = readText(marker);
    if (reclaimer !== null && !ownerLive(reclaimer)) removeStale(marker, reclaimer);
    return;
  }
  try {
    // While `file` holds `seen`, nobody else can change it: its owner is gone and we hold the
    // only marker for that generation. A new owner's text differs (fresh random nonce).
    if (readText(file) === seen) fs.rmSync(file, { force: true });
  } finally {
    fs.rmSync(marker, { force: true });
  }
}

const PLAN_FILE = /^(tp-[0-9a-f]{32})\.json$/;
const MISNAMED = 'is in the plans directory but is not named as a fundkit plan (tp-<32 hex digits>.json)';

/** Whether a directory entry exists at `file` (a dangling symlink included). */
function exists(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Whether `file` is a symbolic link whose target is missing. */
function dangling(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink() && !fs.existsSync(file);
  } catch {
    return false;
  }
}

export class Journal {
  #dir;
  #locks;

  constructor(stateDir) {
    this.#dir = path.join(stateDir, 'plans');
    this.#locks = path.join(stateDir, 'locks');
    fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.#locks, { recursive: true, mode: 0o700 });
  }

  /**
   * Every journal record, as Journal#read gives it: [{id, file, record, text, problem, misnamed}],
   * in file-name order. Every entry whose name is listed is a record: one that cannot be read (a
   * dangling symlink, a directory, no permission) or parsed is listed with its `problem`, never
   * skipped. Any other `.json` file in the plans directory is read and listed too, with `misnamed`
   * saying why its name is wrong (its `id` is its file name): it may be a journal record that was
   * renamed or copied, and only the owner can tell (decision 13); what it holds (a recorded hash, the
   * fields that pass their checks) is reported. Temporary files of an unfinished save (`.tmp-…`) and
   * lock files are not records: a save that never finished its rename never replaced the record.
   */
  list() {
    const entries = [];
    for (const name of fs.readdirSync(this.#dir).sort()) {
      const match = PLAN_FILE.exec(name);
      if (match) {
        entries.push(this.#entry(match[1], name, { listed: true }));
      } else if (name.toLowerCase().endsWith('.json')) {
        entries.push({ ...this.#entry(name, name, { listed: true }), misnamed: MISNAMED });
      }
    }
    return entries;
  }

  /** The plans directory (for messages that tell the owner where a record is). */
  get plansDir() {
    return this.#dir;
  }

  #file(id) {
    if (!isPlanId(id)) throw codedError('PLAN_UNKNOWN', 'that is not a fundkit plan id');
    return path.join(this.#dir, `${id}.json`);
  }

  /**
   * One plan's journal file: null when there is none, else {id, file, record, text, problem}. `problem`
   * is null when the file is readable JSON (`record` holds it), else why it is not ("is empty",
   * "is not readable JSON", "could not be read (EACCES)"), with `record` null. An entry that exists
   * under the plan's name but cannot be read (a dangling symlink, a directory) is such a problem,
   * never "no record". Never throws for a damaged file: what such a record means is decided by
   * src/record.mjs.
   */
  read(id) {
    return this.#entry(id, path.basename(this.#file(id)), { listed: false });
  }

  /**
   * The entry named `name` in the plans directory (see read). `listed`: the name was enumerated
   * from the directory, so it exists whatever a read says (a dangling symlink reads as ENOENT).
   */
  #entry(id, name, { listed }) {
    const file = path.join(this.#dir, name);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT' && !listed && !exists(file)) return null;
      return {
        id,
        file: name,
        record: null,
        text: null,
        problem: `could not be read (${error.code ?? 'read error'}${dangling(file) ? ': a symbolic link to a missing file' : ''})`,
      };
    }
    if (text.trim() === '') return { id, file: name, record: null, text, problem: 'is empty' };
    try {
      return { id, file: name, record: JSON.parse(text), text, problem: null };
    } catch {
      return { id, file: name, record: null, text, problem: 'is not readable JSON' };
    }
  }

  /** The parsed record, or null when there is none; throws when the file is not readable JSON. */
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
   * Take the plan's exclusive lock, or return null when another confirm holds it. Exclusive
   * between processes on this host: the lock file appears atomically with its owner (pid and a
   * random nonce); a lock left by a process that no longer runs is reclaimed race-free (see
   * removeStale), then acquisition is retried.
   */
  lock(id) {
    return acquire(`${this.#file(id)}.lock`);
  }

  /**
   * Take the exclusive lock of one hot wallet on one chain (its nonces), or return null when
   * another confirm, in this or another process, holds it. Same guarantees as `lock`.
   */
  walletLock(chainId, address) {
    if (!Number.isInteger(chainId) || typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
      throw codedError('BAD_WALLET', 'a wallet lock needs a chain id and an address');
    }
    return acquire(path.join(this.#locks, `wallet-${chainId}-${address.toLowerCase()}.lock`));
  }
}

/** Take the lock file, or null when a live owner holds it (see Journal#lock). */
function acquire(lockFile) {
  if (HELD.has(lockFile)) return null;
  const mine = ownerText();
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    if (linkExclusive(lockFile, mine)) {
      HELD.add(lockFile);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        HELD.delete(lockFile);
        if (readText(lockFile) === mine) fs.rmSync(lockFile, { force: true });
      };
    }
    const seen = readText(lockFile);
    if (seen === null) continue;
    if (ownerLive(seen)) return null;
    removeStale(lockFile, seen);
  }
  return null;
}
