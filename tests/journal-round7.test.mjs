// Repair round 7, the journal around the broadcast (real confirm through anvil and an RPC proxy that
// counts eth_sendRawTransaction):
// - F1: Journal#save writes the complete buffer (a short write is continued; zero progress or an
//   error fails the save), fsyncs, renames and reads the file back; the signed record is inspected
//   again before the broadcast. A failed save means zero broadcast calls. On 670d068 the byte count
//   of fs.writeSync was ignored: a short write left a truncated record in place and the transaction
//   was broadcast anyway.
// - F2: the broadcast outcome is journaled only over the exact intact signed record this confirm
//   wrote; a record damaged while the broadcast was in flight is left as it is (decision 13: its plan
//   is possibly sent; spec v5: other plans go on, with the journal warning) and the outcome is
//   answered with the hash. On 670d068 `{...sent, ...outcome}` was saved
//   over the damaged file, so the damage vanished and signing went on.
// - F3: the nonce chosen for a plan is journaled as its own field (`nonceReservation`, bound to the
//   plan id and plan hash) before signing, compared with the signed transaction before the broadcast
//   and on every inspection; a mismatch, or a signed record without it, is damage. On 670d068 a
//   record holding another plan's valid transaction passed every check.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { inspectRecord } from '../src/record.mjs';
import { body } from './helpers.mjs';
import { confirm, prepare, signedTransfer, world } from './world.mjs';

/** A world whose BSC RPC proxy counts broadcasts (`count.broadcasts`); `onBroadcast` runs first. */
async function counted(t) {
  const w = await world(t, { rpcProxy: true });
  const count = { broadcasts: 0, onBroadcast: null };
  w.proxy.onRequest = async (data) => {
    if (data.includes('eth_sendRawTransaction')) {
      count.broadcasts += 1;
      if (count.onBroadcast) await count.onBroadcast();
    }
  };
  const session = await w.open();
  return { w, session, count };
}

const recordFile = (w, planId) => path.join(w.stateDir, 'plans', `${planId}.json`);

/**
 * Make fs.writeSync misbehave for the temporary file of the signed record's save: `mode(requested)`
 * returns how many of the requested bytes to write (0: none; Infinity: all), or throws.
 */
function faultySignedWrite(t, mode) {
  const paths = new Map();
  const { openSync, writeSync, closeSync } = fs;
  fs.openSync = function open(target, ...rest) {
    const fd = openSync.call(this, target, ...rest);
    paths.set(fd, String(target));
    return fd;
  };
  fs.closeSync = function close(fd) {
    paths.delete(fd);
    return closeSync.call(this, fd);
  };
  const hits = { writes: 0 };
  fs.writeSync = function write(fd, data, ...rest) {
    const file = paths.get(fd) ?? '';
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    const targeted =
      /[/\\]plans[/\\]tp-[0-9a-f]{32}\.json\.tmp-/.test(file) && bytes.includes('"state": "signed"');
    if (!targeted) return writeSync.call(this, fd, data, ...rest);
    hits.writes += 1;
    const offset = typeof data === 'string' ? 0 : (rest[0] ?? 0);
    const length = typeof data === 'string' ? bytes.length : (rest[1] ?? bytes.length - offset);
    const amount = Math.min(length, mode(length, hits.writes));
    if (amount === 0) return 0;
    return writeSync.call(this, fd, bytes, offset, amount);
  };
  const restore = () => {
    fs.openSync = openSync;
    fs.writeSync = writeSync;
    fs.closeSync = closeSync;
  };
  t.after(restore);
  return { hits, restore };
}

test('F1: a short write of the signed record is continued: the full record is journaled, then broadcast once', async (t) => {
  const { w, session, count } = await counted(t);
  const { planId } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  // Each write call writes at most half of what was asked.
  const fault = faultySignedWrite(t, (length) => Math.ceil(length / 2));
  const answer = (await confirm(session, planId)).answer;
  fault.restore();
  assert.ok(fault.hits.writes >= 2, 'the short write was continued');
  assert.equal(answer.status, 'sent', JSON.stringify(answer));
  assert.equal(count.broadcasts, 1);
  const info = await inspectRecord(session.app.journal.read(planId));
  assert.equal(info.trusted, true, info.damage);
  assert.equal(info.record.state, 'broadcast');
  assert.equal(info.hash, answer.txHash);
  assert.equal((await w.outgoing()).length, 1);
});

test('F1: a save that makes no progress or fails: zero broadcast calls, and the plan stays an intact prepared record', async (t) => {
  const { w, session, count } = await counted(t);
  const modes = {
    'zero bytes written': () => 0,
    'an I/O error': () => {
      throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
    },
  };
  for (const [name, mode] of Object.entries(modes)) {
    const { planId } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
    const fault = faultySignedWrite(t, mode);
    const answer = (await confirm(session, planId)).answer;
    fault.restore();
    assert.equal(fault.hits.writes, 1, name);
    assert.equal(count.broadcasts, 0, `${name}: no broadcast`);
    assert.notEqual(answer.status, 'sent', `${name}: ${JSON.stringify(answer)}`);
    assert.equal(answer.broadcastAttempted, false, `${name}: ${JSON.stringify(answer)}`);
    const info = await inspectRecord(session.app.journal.read(planId));
    assert.equal(info.trusted, true, `${name}: ${info.damage}`);
    assert.equal(info.record.state, 'prepared', name);
    assert.equal(info.record.tx, undefined, name);
    const leftovers = fs.readdirSync(path.join(w.stateDir, 'plans')).filter((file) => file.includes('.tmp-'));
    assert.deepEqual(leftovers, [], `${name}: no temporary file left`);
  }
  assert.equal(await w.hotTxCount(), 0);
});

test('F1: a signed record that does not read back as written: zero broadcast calls, the damage stays and blocks its plan; another plan is sent with the warning', async (t) => {
  const { w, session, count } = await counted(t);
  const { planId } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const file = recordFile(w, planId);
  // The storage returns other bytes than were written: right after the rename, the record is cut.
  const { renameSync } = fs;
  fs.renameSync = function rename(from, to, ...rest) {
    const result = renameSync.call(this, from, to, ...rest);
    if (String(to) === file && fs.readFileSync(file, 'utf8').includes('"state": "signed"')) {
      fs.truncateSync(file, 300);
    }
    return result;
  };
  t.after(() => {
    fs.renameSync = renameSync;
  });
  const answer = (await confirm(session, planId)).answer;
  fs.renameSync = renameSync;
  assert.equal(count.broadcasts, 0, JSON.stringify(answer));
  assert.equal(answer.broadcastAttempted, false, JSON.stringify(answer));
  assert.notEqual(answer.status, 'sent');
  assert.equal(fs.statSync(file).size, 300, 'the damaged record is left as it is');
  const other = (await prepare(session, { exchange: 'binance', amount: '1', network: 'arbitrum' })).answer
    .plan;
  const sent = (await confirm(session, other.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  assert.equal(sent.journalWarning.damagedRecords[0].planId, planId);
  assert.equal(await w.hotTxCount('arbitrum'), 1);
  const again = (await confirm(session, planId)).answer;
  assert.equal(again.error, 'PLAN_CORRUPT', JSON.stringify(again));
  assert.equal(count.broadcasts, 0, 'the damaged plan is never broadcast');
});

test('F2: a record damaged while its broadcast is in flight stays damaged; the outcome is answered with the hash; its plan is blocked, another plan is sent', async (t) => {
  const { w, session, count } = await counted(t);
  const { planId } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const file = recordFile(w, planId);
  let damaged = null;
  count.onBroadcast = async () => {
    fs.truncateSync(file, 200);
    damaged = fs.readFileSync(file);
  };
  const answer = (await confirm(session, planId)).answer;
  count.onBroadcast = null;
  assert.equal(count.broadcasts, 1);
  assert.match(answer.txHash ?? '', /^0x[0-9a-f]{64}$/, JSON.stringify(answer));
  assert.equal(answer.status, 'sent', JSON.stringify(answer));
  assert.equal(answer.journalDamaged, true, JSON.stringify(answer));
  assert.match(answer.unblock, /A damaged journal record/);
  assert.equal(answer.journalWarning.damagedRecords[0].planId, planId);
  assert.deepEqual(fs.readFileSync(file), damaged, 'the damaged bytes were not overwritten');
  // Later: status reports the damaged plan possibly sent; another plan is sent, with the warning.
  const other = (await prepare(session, { exchange: 'bybit', amount: '1', network: 'arbitrum' })).answer.plan;
  const sent = (await confirm(session, other.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  assert.equal(sent.journalWarning.damagedRecords[0].planId, planId);
  const status = body(await session.call('topup_status', { planId }));
  assert.equal(status.error, 'PLAN_CORRUPT', JSON.stringify(status));
  assert.equal(await w.hotTxCount('arbitrum'), 1);
  assert.equal(count.broadcasts, 1, 'the damaged plan was broadcast once, never again');
});

test("F3: a record carrying another plan's valid signed transaction is damage: status is PLAN_CORRUPT, and the warning names it on another plan's send", async (t) => {
  const { w, session } = await counted(t);
  const first = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const second = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  assert.equal((await confirm(session, first.planId)).answer.status, 'sent');
  assert.equal((await confirm(session, second.planId)).answer.status, 'sent');
  // The first plan's record now holds the second plan's transaction (same wallet, chain, token,
  // recipient and amount: every transfer check passes; only the nonce differs).
  const firstFile = recordFile(w, first.planId);
  const firstRecord = JSON.parse(fs.readFileSync(firstFile, 'utf8'));
  const secondRecord = JSON.parse(fs.readFileSync(recordFile(w, second.planId), 'utf8'));
  fs.writeFileSync(firstFile, `${JSON.stringify({ ...firstRecord, tx: secondRecord.tx }, null, 2)}\n`);
  const info = await inspectRecord(session.app.journal.read(first.planId));
  assert.equal(info.trusted, false, 'the record is damaged');
  assert.ok(
    info.damagedFields.some((entry) => entry.field === 'nonceReservation'),
    JSON.stringify(info.damagedFields),
  );
  const status = body(await session.call('topup_status', { planId: first.planId }));
  assert.equal(status.error, 'PLAN_CORRUPT', JSON.stringify(status));
  const third = (await prepare(session, { exchange: 'binance', amount: '1', network: 'arbitrum' })).answer
    .plan;
  const sent = (await confirm(session, third.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  assert.equal(sent.journalWarning.damagedRecords[0].planId, first.planId);
  assert.equal(await w.hotTxCount('arbitrum'), 1);
});

test('F3: the nonce reservation is journaled before signing, bound to the plan; a signed record without one, or bound to another plan, is damage', async (t) => {
  const { w, session } = await counted(t);
  const plan = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  // The reservation is on disk when the signer is called.
  const signer = session.app.credentials.signer();
  const sign = signer.signTransfer.bind(signer);
  let seen = null;
  signer.signTransfer = (request) => {
    seen = JSON.parse(fs.readFileSync(recordFile(w, plan.planId), 'utf8'));
    return sign(request);
  };
  const sent = (await confirm(session, plan.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  assert.equal(seen?.state, 'prepared');
  assert.deepEqual(seen.nonceReservation, {
    planId: plan.planId,
    planHash: plan.hash,
    chainId: 56,
    nonce: 0,
  });
  const record = JSON.parse(fs.readFileSync(recordFile(w, plan.planId), 'utf8'));
  assert.deepEqual(record.nonceReservation, seen.nonceReservation);
  // Variants of the signed record, inspected.
  const tx = await signedTransfer(plan, { nonce: 0 });
  const variants = {
    'no reservation': { ...record, nonceReservation: undefined },
    'another plan id': {
      ...record,
      nonceReservation: { ...record.nonceReservation, planId: `tp-${'0'.repeat(32)}` },
    },
    'another plan hash': {
      ...record,
      nonceReservation: { ...record.nonceReservation, planHash: 'sha256:00' },
    },
    'another chain': { ...record, nonceReservation: { ...record.nonceReservation, chainId: 42161 } },
    'another nonce': { ...record, nonceReservation: { ...record.nonceReservation, nonce: 1 } },
    'a nonce that is not an integer': {
      ...record,
      nonceReservation: { ...record.nonceReservation, nonce: '0' },
    },
    'a signed tx with another nonce': { ...record, tx: await signedTransfer(plan, { nonce: 5 }) },
  };
  for (const [name, variant] of Object.entries(variants)) {
    const text = JSON.stringify(variant, null, 2);
    const info = await inspectRecord({ id: plan.planId, record: JSON.parse(text), text, problem: null });
    assert.equal(info.trusted, false, name);
    assert.ok(
      info.damagedFields.some((entry) => entry.field === 'nonceReservation'),
      `${name}: ${JSON.stringify(info.damagedFields)}`,
    );
    // Never a "verified" nonce from the raw transaction of a damaged record.
    assert.equal(info.nonce, undefined, name);
  }
  const intact = await inspectRecord({
    id: plan.planId,
    record: { ...record, tx: { ...tx, hash: tx.hash } },
    text: '',
    problem: null,
  });
  assert.equal(intact.trusted, true, intact.damage);
  assert.equal(intact.nonce, 0);
});

test('F3: a signed transaction whose nonce is not the reserved one is never journaled or broadcast', async (t) => {
  const { w, session, count } = await counted(t);
  const plan = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const signer = session.app.credentials.signer();
  const sign = signer.signTransfer.bind(signer);
  signer.signTransfer = (request) => sign({ ...request, nonce: request.nonce + 3 });
  const answer = (await confirm(session, plan.planId)).answer;
  assert.equal(answer.error, 'SIGNED_TX_MISMATCH', JSON.stringify(answer));
  assert.equal(count.broadcasts, 0);
  const record = JSON.parse(fs.readFileSync(recordFile(w, plan.planId), 'utf8'));
  assert.equal(record.tx, undefined);
  assert.equal(await w.hotTxCount(), 0);
});
