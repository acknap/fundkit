// Repair round 8, G2 + G3: the order of the last steps before the signer call. The nonce
// reservation is saved (write, fsync, rename, read back) first; then the plan's own record is read
// again (spec v5, decision 13: a damaged record blocks only its own plan, so the whole-journal scan
// of spec v4 became a re-read of this plan's record); then the plan's expiry is checked; then the
// signer is called, with nothing awaited between the expiry check and the signer call. On c6ff89f
// the checks ran before the reservation save (observed order: list > clock > reservation saved >
// sign), so damage or the plan's expiry that appeared during the save went unseen and the plan was
// signed.
// Spec v3, D-G3: the native-balance recheck sits after that expiry check and is followed by one more
// expiry check, so nothing is awaited between the last expiry check and the signer call.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { body } from './helpers.mjs';
import { APPROVE, confirm, prepare, world } from './world.mjs';

const PAST_EXPIRY_MS = 16 * 60_000;
const DAMAGED_ID = `tp-${'d'.repeat(32)}`;

/**
 * A Binance plan on BSC through the RPC proxy, prepared. `signs` counts signer calls, `broadcasts`
 * counts eth_sendRawTransaction requests reaching the proxy, and `onReservationSaved()` (set by the
 * test) runs inside journal.save of the nonce reservation, after the save itself.
 */
async function setup(t) {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const counts = { signs: 0, broadcasts: 0, reservationSaves: 0 };
  const signer = session.app.credentials.signer();
  const sign = signer.signTransfer.bind(signer);
  const hooks = { onReservationSaved: null, onSign: null };
  signer.signTransfer = (...args) => {
    counts.signs += 1;
    hooks.onSign?.();
    return sign(...args);
  };
  w.proxy.onRequest = async (data) => {
    if (data.includes('eth_sendRawTransaction')) counts.broadcasts += 1;
  };
  const { journal } = session.app;
  const save = journal.save.bind(journal);
  journal.save = (record) => {
    const text = save(record);
    if (record.state === 'prepared' && record.nonceReservation) {
      counts.reservationSaves += 1;
      hooks.onReservationSaved?.(record);
    }
    return text;
  };
  const { plan } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
  return { w, session, plan, counts, hooks, journal };
}

test("G2 (spec v5): this plan's own record damaged while the nonce reservation is saved -> PLAN_CORRUPT, possibly sent, zero signer calls, zero broadcasts", async (t) => {
  const { w, session, plan, counts, hooks, journal } = await setup(t);
  hooks.onReservationSaved = () => {
    fs.writeFileSync(path.join(journal.plansDir, `${plan.planId}.json`), '{ not json');
  };
  const { answer } = await confirm(session, plan.planId);
  assert.equal(counts.reservationSaves, 1, 'the reservation was saved once');
  assert.equal(answer.error, 'PLAN_CORRUPT', JSON.stringify(answer));
  assert.equal(answer.possiblySent, true);
  assert.equal(answer.nothingSent, undefined);
  assert.equal(answer.journalWarning.damagedRecords[0].planId, plan.planId);
  assert.equal(counts.signs, 0, 'the signer was never called');
  assert.equal(counts.broadcasts, 0, 'nothing was broadcast');
  assert.equal(await w.hotTxCount(), 0);
  assert.equal((await w.outgoing()).length, 0, 'no transfer');
});

test("G2 (spec v5): another plan's record damaged while the nonce reservation is saved -> this plan is sent once, with the warning", async (t) => {
  const { w, session, plan, counts, hooks, journal } = await setup(t);
  hooks.onReservationSaved = () => {
    fs.writeFileSync(path.join(journal.plansDir, `${DAMAGED_ID}.json`), '{ not json');
  };
  const { answer } = await confirm(session, plan.planId);
  assert.equal(answer.status, 'sent', JSON.stringify(answer));
  assert.ok(
    answer.journalWarning.damagedRecords.some((entry) => entry.planId === DAMAGED_ID),
    JSON.stringify(answer.journalWarning),
  );
  assert.equal(counts.signs, 1);
  assert.equal(counts.broadcasts, 1);
  assert.equal((await w.outgoing()).length, 1, 'one transfer');
});

test('G3: the clock passes expiry while the nonce reservation is saved -> PLAN_EXPIRED, zero signer calls, zero transfers', async (t) => {
  const { w, session, plan, counts, hooks } = await setup(t);
  hooks.onReservationSaved = () => {
    w.clock.offsetMs = PAST_EXPIRY_MS;
  };
  const { answer } = await confirm(session, plan.planId);
  assert.equal(counts.reservationSaves, 1, 'the reservation was saved once');
  assert.equal(answer.error, 'PLAN_EXPIRED', JSON.stringify(answer));
  assert.equal(answer.nothingSent, true);
  assert.equal(counts.signs, 0, 'the signer was never called');
  assert.equal(counts.broadcasts, 0, 'nothing was broadcast');
  assert.equal(await w.hotTxCount(), 0);
  assert.equal((await w.outgoing()).length, 0, 'no transfer');
  const status = body(await session.call('topup_status', { planId: plan.planId }));
  assert.equal(status.error, 'PLAN_NOT_SENT', JSON.stringify(status));
  assert.equal(status.state, 'refused');
});

test('G2/G3 + D-G3: an ordinary confirm records the order reservation saved > own record read > clock > gas read > clock > sign', async (t) => {
  const { w, session, plan, counts, hooks, journal } = await setup(t);
  const events = [];
  let armed = false;
  // Armed once the owner approved: only the steps after the card are recorded.
  w.answers.elicit = () => {
    armed = true;
    return APPROVE();
  };
  const read = journal.read.bind(journal);
  journal.read = (id) => {
    if (armed && id === plan.planId) events.push('read');
    return read(id);
  };
  let offset = 0;
  Object.defineProperty(w.clock, 'offsetMs', {
    get() {
      if (armed) events.push('clock');
      return offset;
    },
    set(value) {
      offset = value;
    },
  });
  hooks.onReservationSaved = () => events.push('reservation saved');
  // Spec v3, D-G3: the native-balance read of the gas recheck.
  w.proxy.onRequest = async (data) => {
    if (data.includes('eth_sendRawTransaction')) counts.broadcasts += 1;
    if (armed && data.includes('eth_getBalance')) events.push('gas');
  };
  hooks.onSign = () => {
    events.push('sign');
    armed = false;
  };
  const { answer } = await confirm(session, plan.planId);
  assert.equal(answer.status, 'sent', JSON.stringify(answer));
  assert.equal(counts.signs, 1);
  const from = events.lastIndexOf('reservation saved');
  assert.ok(from >= 0, `events: ${events.join(' > ')}`);
  assert.deepEqual(
    events.slice(from),
    ['reservation saved', 'read', 'clock', 'gas', 'clock', 'sign'],
    `events: ${events.join(' > ')}`,
  );
  // Nothing of the re-read or the expiry check comes after the signer call.
  assert.equal(events.indexOf('sign'), events.length - 1);
});
