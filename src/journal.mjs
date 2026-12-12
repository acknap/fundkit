// The persisted journal of top-up plans: one JSON file per plan under FUNDKIT_STATE_DIR/plans.
//
// Every write is atomic (temporary file, fsync, rename, fsync of the directory). On confirm the
// signed transaction and its hash are written here before the broadcast, so a plan is broadcast
// at most once across repeated confirms, restarts and timeouts. A confirm holds an exclusive
// lock file for the plan while it runs (exclusive between processes; see Journal#lock), and the
// hot wallet's lock for the chain from the nonce choice through the broadcast attempt
// (Journal#walletLock, under FUNDKIT_STATE_DIR/locks).
//
// Phase B (decision 5): transfers between an exchange's own accounts are journaled the same way, one
// JSON file per transfer under FUNDKIT_STATE_DIR/transfers, kept fully apart from plans/; one transfer
// at a time per exchange (Journal#transferLock).
//
// Phase C (decision 7): withdrawals to the hot wallet are journaled the same way, one JSON file per withdrawal
// under FUNDKIT_STATE_DIR/withdrawals, kept apart from plans/ and transfers/; one withdrawal at a time per
// exchange (Journal#withdrawalExchangeLock) and one call at a time per withdrawal (Journal#withdrawalLock).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codedError } from './errors.mjs';
import { EXCHANGES } from './credentials/exchanges.mjs';
import { isPlanId } from './plan.mjs';
import { isTransferId } from './transfers/record.mjs';
import { isWithdrawalId } from './withdrawals/record.mjs';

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

/**
 * Write all of `buffer` to `fd`: fs.writeSync may write fewer bytes than asked, so the write is
 * continued from where it stopped; a call that writes nothing fails (never an endless loop).
 */
function writeAll(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    if (!Number.isInteger(written) || written <= 0) {
      throw codedError(
        'JOURNAL_WRITE_FAILED',
        `a write made no progress at byte ${offset} of ${buffer.length}`,
      );
    }
    offset += written;
  }
}

/**
 * The start time of process `pid` in clock ticks since boot (Linux: field 22 of /proc/<pid>/stat),
 * as a string of digits, or null where it cannot be read (no /proc, the process is gone). Together
 * with the pid it identifies one process: a pid reused by a later process has another start time.
 */
function startTime(pid) {
  let stat;
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  // The command name (field 2) is in parentheses and may contain spaces: fields 3... follow the
  // last ')'.
  const field = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  return /^\d+$/.test(field ?? '') ? field : null;
}

/** Lock files held by this process (shared by every Journal instance in it). */
const HELD = new Set();
/**
 * An owner text: pid, a random nonce, and the owner's start time where it can be read (fundkit up
 * to 670d068 wrote no start time).
 */
const OWNER = /^(\d+) ([0-9a-f]{32})(?: (\d+))?\n$/;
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

const OWN_START = startTime(process.pid);

function ownerText() {
  const nonce = crypto.randomBytes(16).toString('hex');
  return `${process.pid} ${nonce}${OWN_START ? ` ${OWN_START}` : ''}\n`;
}

/**
 * Whether the owner recorded in a lock or marker text is a live process other than this one. A
 * text of this process that this process does not hold, a dead process's, a malformed one (never
 * written by this version: every owner file appears complete), or one whose recorded start time is
 * not the start time of the process now running under that pid (the pid was reused) is stale. A
 * text without a start time (fundkit up to 670d068) whose pid is alive cannot be told apart from a
 * live owner, so it is respected (docs/troubleshooting.md, section "A wallet lock that will not clear").
 */
function ownerLive(text) {
  const match = OWNER.exec(text);
  if (!match) return false;
  const pid = Number(match[1]);
  if (pid === process.pid || !pidAlive(pid)) return false;
  if (match[3] === undefined) return true;
  const now = startTime(pid);
  return now === null || now === match[3];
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
const TRANSFER_FILE = /^(tr-[0-9a-f]{32})\.json$/;
const TRANSFER_MISNAMED =
  'is in the transfers directory but is not named as a fundkit transfer (tr-<32 hex digits>.json)';
const WITHDRAWAL_FILE = /^(wd-[0-9a-f]{32})\.json$/;
const WITHDRAWAL_MISNAMED =
  'is in the withdrawals directory but is not named as a fundkit withdrawal (wd-<32 hex digits>.json)';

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
  #transfers;
  #withdrawals;
  #readOnly;

  /**
   * `readOnly` (for `fundkit inspect`): no directory is created and nothing can be written or
   * locked; a plans directory that does not exist holds no records.
   */
  constructor(stateDir, { readOnly = false } = {}) {
    this.#dir = path.join(stateDir, 'plans');
    this.#locks = path.join(stateDir, 'locks');
    this.#transfers = path.join(stateDir, 'transfers');
    this.#withdrawals = path.join(stateDir, 'withdrawals');
    this.#readOnly = readOnly;
    if (readOnly) return;
    fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.#locks, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.#transfers, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.#withdrawals, { recursive: true, mode: 0o700 });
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
    return this.#listIn(this.#dir, PLAN_FILE, MISNAMED);
  }

  /**
   * Every transfer record (Phase B), as Journal#list gives plans: [{id, file, record, text, problem,
   * misnamed}] from the transfers directory only, never from plans/.
   */
  listTransfers() {
    return this.#listIn(this.#transfers, TRANSFER_FILE, TRANSFER_MISNAMED);
  }

  /**
   * Every withdrawal record (Phase C), as Journal#list gives plans: [{id, file, record, text, problem,
   * misnamed}] from the withdrawals directory only.
   */
  listWithdrawals() {
    return this.#listIn(this.#withdrawals, WITHDRAWAL_FILE, WITHDRAWAL_MISNAMED);
  }

  #listIn(dir, pattern, misnamed) {
    const entries = [];
    if (this.#readOnly && !fs.existsSync(dir)) return entries;
    for (const name of fs.readdirSync(dir).sort()) {
      const match = pattern.exec(name);
      if (match) {
        entries.push(this.#entry(match[1], name, { listed: true, dir }));
      } else if (name.toLowerCase().endsWith('.json')) {
        entries.push({ ...this.#entry(name, name, { listed: true, dir }), misnamed });
      }
    }
    return entries;
  }

  /** The transfers directory (for messages that tell the owner where a record is). */
  get transfersDir() {
    return this.#transfers;
  }

  /** The withdrawals directory (for messages that tell the owner where a record is). */
  get withdrawalsDir() {
    return this.#withdrawals;
  }

  /** The plans directory (for messages that tell the owner where a record is). */
  get plansDir() {
    return this.#dir;
  }

  #writable() {
    if (this.#readOnly) throw new Error('this journal was opened read-only');
  }

  #file(id) {
    if (!isPlanId(id)) throw codedError('PLAN_UNKNOWN', 'that is not a fundkit plan id');
    return path.join(this.#dir, `${id}.json`);
  }

  #transferFile(id) {
    if (!isTransferId(id)) throw codedError('TRANSFER_UNKNOWN', 'that is not a fundkit transfer id');
    return path.join(this.#transfers, `${id}.json`);
  }

  #withdrawalFile(id) {
    if (!isWithdrawalId(id)) throw codedError('WITHDRAWAL_UNKNOWN', 'that is not a fundkit withdrawal id');
    return path.join(this.#withdrawals, `${id}.json`);
  }

  /** One withdrawal's journal file, as Journal#read gives a plan's: null when there is none. */
  readWithdrawal(id) {
    return this.#entry(id, path.basename(this.#withdrawalFile(id)), {
      listed: false,
      dir: this.#withdrawals,
    });
  }

  /** Write a withdrawal record atomically and durably (as Journal#save), and return the text written. */
  saveWithdrawal(record) {
    this.#writable();
    return writeRecord(this.#withdrawals, this.#withdrawalFile(record.withdrawalId), record);
  }

  /**
   * Take the exchange's withdrawal lock (one withdrawal at a time per exchange, decision 7), or null when
   * another call holds it. Same guarantees as `lock`.
   */
  withdrawalExchangeLock(exchange) {
    this.#writable();
    if (typeof exchange !== 'string' || !Object.hasOwn(EXCHANGES, exchange)) {
      throw codedError('UNKNOWN_EXCHANGE', 'a withdrawal lock needs a supported exchange');
    }
    return acquire(path.join(this.#locks, `withdraw-${exchange}.lock`));
  }

  /** Take one withdrawal's lock (one confirm or status at a time), or null when another call holds it. */
  withdrawalLock(id) {
    this.#writable();
    return acquire(`${this.#withdrawalFile(id)}.lock`);
  }

  /** One transfer's journal file, as Journal#read gives a plan's: null when there is none. */
  readTransfer(id) {
    return this.#entry(id, path.basename(this.#transferFile(id)), { listed: false, dir: this.#transfers });
  }

  /** Write a transfer record atomically and durably (as Journal#save), and return the text written. */
  saveTransfer(record) {
    this.#writable();
    return writeRecord(this.#transfers, this.#transferFile(record.transferId), record);
  }

  /**
   * Take the exchange's transfer lock (one transfer at a time per exchange, decision 5), or return null
   * when another call holds it. Same guarantees as `lock`.
   */
  transferLock(exchange) {
    this.#writable();
    if (typeof exchange !== 'string' || !Object.hasOwn(EXCHANGES, exchange)) {
      throw codedError('UNKNOWN_EXCHANGE', 'a transfer lock needs a supported exchange');
    }
    return acquire(path.join(this.#locks, `transfer-${exchange}.lock`));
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
    return this.#entry(id, path.basename(this.#file(id)), { listed: false, dir: this.#dir });
  }

  /**
   * The entry named `name` in the plans directory (see read). `listed`: the name was enumerated
   * from the directory, so it exists whatever a read says (a dangling symlink reads as ENOENT).
   */
  #entry(id, name, { listed, dir }) {
    const file = path.join(dir, name);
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

  /**
   * Write the record atomically and durably, and return the exact text written. The whole buffer
   * is written (a short write is continued; a write that makes no progress, or any error, fails
   * the save with JOURNAL_WRITE_FAILED and removes the temporary file, so the record in place is
   * unchanged), fsynced and renamed into place; then the file is read back and must hold exactly
   * that text and parse (JOURNAL_VERIFY_FAILED otherwise: the file in place may be damaged).
   */
  save(record) {
    this.#writable();
    return writeRecord(this.#dir, this.#file(record.plan.planId), record);
  }

  /**
   * Take the plan's exclusive lock, or return null when another confirm holds it. Exclusive
   * between processes on this host: the lock file appears atomically with its owner (pid and a
   * random nonce); a lock left by a process that no longer runs is reclaimed race-free (see
   * removeStale), then acquisition is retried.
   */
  lock(id) {
    this.#writable();
    return acquire(`${this.#file(id)}.lock`);
  }

  /**
   * Take the exclusive lock of one hot wallet on one chain (its nonces), or return null when
   * another confirm, in this or another process, holds it. Same guarantees as `lock`.
   */
  walletLock(chainId, address) {
    this.#writable();
    if (!Number.isInteger(chainId) || typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
      throw codedError('BAD_WALLET', 'a wallet lock needs a chain id and an address');
    }
    return acquire(this.#walletLockFile(chainId, address));
  }

  #walletLockFile(chainId, address) {
    return path.join(this.#locks, `wallet-${chainId}-${address.toLowerCase()}.lock`);
  }

  /**
   * Who holds the wallet+chain lock, for a WALLET_BUSY message: {file, pid, startTimeRecorded},
   * or null when the lock file is absent or names no readable owner.
   */
  walletLockHolder(chainId, address) {
    if (!Number.isInteger(chainId) || typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
      return null;
    }
    const file = this.#walletLockFile(chainId, address);
    let text;
    try {
      text = readText(file);
    } catch {
      return null;
    }
    const match = text === null ? null : OWNER.exec(text);
    if (!match) return null;
    return { file, pid: Number(match[1]), startTimeRecorded: match[3] !== undefined };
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

/**
 * Write `record` to `file` in `dir` atomically and durably (see Journal#save) and return the text written.
 */
function writeRecord(dir, file, record) {
  const text = `${JSON.stringify({ ...record, updatedAt: new Date().toISOString() }, null, 2)}\n`;
  const buffer = Buffer.from(text, 'utf8');
  const temp = `${file}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  let renamed = false;
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      writeAll(fd, buffer);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
    renamed = true;
    fsyncDir(dir);
  } catch (error) {
    if (!renamed) fs.rmSync(temp, { force: true });
    throw codedError(
      'JOURNAL_WRITE_FAILED',
      `the journal record ${path.basename(file)} could not be ${renamed ? 'made durable' : 'written'} (${error.code ?? error.message})`,
    );
  }
  let back;
  try {
    back = fs.readFileSync(file);
  } catch (error) {
    throw codedError(
      'JOURNAL_VERIFY_FAILED',
      `the journal record ${path.basename(file)} could not be read back (${error.code ?? 'read error'})`,
    );
  }
  let parsed = false;
  try {
    JSON.parse(back.toString('utf8'));
    parsed = true;
  } catch {
    parsed = false;
  }
  if (!parsed || !back.equals(buffer)) {
    throw codedError(
      'JOURNAL_VERIFY_FAILED',
      `the journal record ${path.basename(file)} does not read back as it was written`,
    );
  }
  return text;
}
