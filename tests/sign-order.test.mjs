// Repair round 8, G2 + G3: the order of the last steps before the signer call. The nonce
// reservation is saved (write, fsync, rename, read back) first; then the whole journal is scanned
// for damaged records (decision 13); then the plan's expiry is checked; then the signer is called,
// with nothing awaited between the expiry check and the signer call. On c6ff89f the scan and the
// expiry check ran before the reservation save (observed order: list > clock > reservation saved >
// sign), so a damaged record or the plan's expiry that appeared during the save went unseen and the
// plan was signed (and, for a damaged record, broadcast).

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

test('G2: a damaged record that appears while the nonce reservation is saved -> JOURNAL_DAMAGED, zero signer calls, zero broadcasts', async (t) => {
  const { w, session, plan, counts, hooks, journal } = await setup(t);
  hooks.onReservationSaved = () => {
    fs.writeFileSync(path.join(journal.plansDir, `${DAMAGED_ID}.json`), '{ not json');
  };
  const { answer } = await confirm(session, plan.planId);
  assert.equal(counts.reservationSaves, 1, 'the reservation was saved once');
  assert.equal(answer.error, 'JOURNAL_DAMAGED', JSON.stringify(answer));
  assert.equal(answer.nothingSent, true);
  assert.ok(
    answer.damagedRecords.some((entry) => entry.planId === DAMAGED_ID),
    JSON.stringify(answer.damagedRecords),
  );
  assert.equal(counts.signs, 0, 'the signer was never called');
  assert.equal(counts.broadcasts, 0, 'nothing was broadcast');
  assert.equal(await w.hotTxCount(), 0);
  assert.equal((await w.outgoing()).length, 0, 'no transfer');
  assert.equal(session.app.journal.load(plan.planId).tx, undefined, 'nothing journaled as signed');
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

test('G2/G3: an ordinary confirm records the order reservation saved > list > clock > sign', async (t) => {
  const { w, session, plan, counts, hooks, journal } = await setup(t);
  const events = [];
  let armed = false;
  // Armed once the owner approved: only the steps after the card are recorded.
  w.answers.elicit = () => {
    armed = true;
    return APPROVE();
  };
  const list = journal.list.bind(journal);
  journal.list = () => {
    if (armed) events.push('list');
    return list();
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
    ['reservation saved', 'list', 'clock', 'sign'],
    `events: ${events.join(' > ')}`,
  );
  // Nothing of the scan or the expiry check comes after the signer call.
  assert.equal(events.indexOf('sign'), events.length - 1);
});
