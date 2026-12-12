// Repair round 12, item 1: a stale unsigned nonce reservation. Confirm journals `nonceReservation`
// before the signer call. On a82c99d a signer refusal (WALLET_ADDRESS_MISMATCH) or a stop before a
// signed transaction was journaled left the plan `prepared`, intact, still holding the reservation;
// nonce selection skips pre-signing records, so another plan on the same wallet and chain took and
// persisted the same nonce (A and B both `reserved 0`). Decision 13: nonces come from the
// reservations of healthy records, so no two intact records may hold the same reservation.
// Fixed: (a) a confirm that reserved a nonce and did not journal a signed transaction clears its
// reservation before it returns; (b) under the wallet+chain lock, nonce selection clears the
// reservation of any other intact pre-signing record on that wallet and chain (abandoned, for
// example by a crash between the reservation and the signature) before the nonce can be reused.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Journal } from '../src/journal.mjs';
import { inspectRecord } from '../src/record.mjs';
import { TEST_KEY_ADDRESS } from './helpers.mjs';
import { confirm, nonceReservation, prepare, world } from './world.mjs';

const OTHER = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';

/** The reservations held by intact journal records: [{planId, state, nonce}]. */
async function intactReservations(stateDir) {
  const journal = new Journal(stateDir, { readOnly: true });
  const held = [];
  for (const entry of journal.list()) {
    const info = await inspectRecord(entry);
    assert.ok(info.trusted, `record ${info.file} is intact: ${info.damage}`);
    if (info.record.nonceReservation !== undefined) {
      held.push({ planId: info.id, state: info.record.state, nonce: info.record.nonceReservation.nonce });
    }
  }
  return held;
}

async function assertDistinct(stateDir, when) {
  const held = await intactReservations(stateDir);
  const nonces = held.map((entry) => `${entry.nonce}`);
  assert.equal(
    new Set(nonces).size,
    nonces.length,
    `${when}: two intact records share a reservation: ${JSON.stringify(held)}`,
  );
  return held;
}

function recordFile(w, planId) {
  return path.join(w.stateDir, 'plans', `${planId}.json`);
}

function readRecord(w, planId) {
  return JSON.parse(fs.readFileSync(recordFile(w, planId), 'utf8'));
}

test("reviewer's sequence: A refused by the signer, restart, B sent, A retried -> distinct reservations throughout, each plan sent once, 2 transfers", async (t) => {
  const w = await world(t);
  w.doppler.secrets.HOT_WALLET_EVM_ADDRESS = OTHER;
  const first = await w.open();
  const a = (await prepare(first, { exchange: 'binance', amount: '1' })).answer.plan.planId;
  const refused = (await confirm(first, a)).answer;
  assert.equal(refused.error, 'WALLET_ADDRESS_MISMATCH', JSON.stringify(refused));
  assert.equal(refused.nothingSent, true);
  const afterRefusal = readRecord(w, a);
  assert.equal(afterRefusal.state, 'prepared');
  assert.equal(afterRefusal.nonceReservation, undefined, 'the refused confirm cleared its reservation');
  await first.close();

  // Restart with the address fixed.
  w.doppler.secrets.HOT_WALLET_EVM_ADDRESS = TEST_KEY_ADDRESS;
  const restarted = await w.open();
  const b = (await prepare(restarted, { exchange: 'binance', amount: '1' })).answer.plan.planId;
  const sentB = (await confirm(restarted, b)).answer;
  assert.equal(sentB.status, 'sent', JSON.stringify(sentB));
  await assertDistinct(w.stateDir, 'after B');

  const sentA = (await confirm(restarted, a)).answer;
  assert.equal(sentA.status, 'sent', JSON.stringify(sentA));
  assert.notEqual(sentA.txHash, sentB.txHash);
  const held = await assertDistinct(w.stateDir, 'after A');
  assert.deepEqual(held.map((entry) => entry.nonce).sort(), [0, 1]);
  // A again: its journaled transaction, never a second one.
  const again = (await confirm(restarted, a)).answer;
  assert.equal(again.txHash, sentA.txHash, JSON.stringify(again));
  assert.equal(again.already, true, JSON.stringify(again));
  assert.equal((await w.outgoing()).length, 2);
  assert.equal(await w.hotTxCount(), 2);
});

test('crash between the reservation and the signature: another plan confirming on that wallet and chain clears the abandoned reservation first', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const a = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  // A confirm of A that reserved nonce 0 (durable) and stopped before a signed transaction was journaled.
  const crashed = { ...readRecord(w, a.planId), nonceReservation: nonceReservation(a, 0) };
  fs.writeFileSync(recordFile(w, a.planId), `${JSON.stringify(crashed, null, 2)}\n`);
  assert.deepEqual(await intactReservations(w.stateDir), [{ planId: a.planId, state: 'prepared', nonce: 0 }]);

  const b = (await prepare(session, { exchange: 'bybit', amount: '1' })).answer.plan.planId;
  const sentB = (await confirm(session, b)).answer;
  assert.equal(sentB.status, 'sent', JSON.stringify(sentB));
  const held = await assertDistinct(w.stateDir, 'after B');
  assert.deepEqual(held, [{ planId: b, state: 'broadcast', nonce: 0 }]);
  assert.equal(readRecord(w, a.planId).nonceReservation, undefined, "A's abandoned reservation was cleared");
  assert.equal(readRecord(w, a.planId).state, 'prepared', 'A stays confirmable');

  const sentA = (await confirm(session, a.planId)).answer;
  assert.equal(sentA.status, 'sent', JSON.stringify(sentA));
  await assertDistinct(w.stateDir, 'after A');
  assert.equal((await w.outgoing()).length, 2);
  assert.equal(await w.hotTxCount(), 2);
});

test("an abandoned reservation whose plan's lock is held by a running confirm: the other plan is not signed (WALLET_BUSY), and no nonce is shared", async (t) => {
  const w = await world(t);
  const session = await w.open();
  const a = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const crashed = { ...readRecord(w, a.planId), nonceReservation: nonceReservation(a, 0) };
  fs.writeFileSync(recordFile(w, a.planId), `${JSON.stringify(crashed, null, 2)}\n`);
  // Another confirm of A holds A's plan lock (here taken directly).
  const release = new Journal(w.stateDir).lock(a.planId);
  assert.ok(release);
  t.after(() => release());

  const b = (await prepare(session, { exchange: 'bybit', amount: '1' })).answer.plan.planId;
  const held = (await confirm(session, b)).answer;
  assert.equal(held.error, 'WALLET_BUSY', JSON.stringify(held));
  assert.equal(held.nothingSent, true);
  assert.match(held.message, new RegExp(a.planId));
  // Follow-ups, decision 14: this WALLET_BUSY carries the unblock pointer too.
  assert.equal(held.unblock, 'docs/troubleshooting.md, section "A wallet lock that will not clear"');
  assert.equal(readRecord(w, b).state, 'prepared');
  await assertDistinct(w.stateDir, 'after the hold');
  assert.equal((await w.outgoing()).length, 0);

  // Once that lock is released, B clears A's reservation and is sent.
  release();
  const sentB = (await confirm(session, b)).answer;
  assert.equal(sentB.status, 'sent', JSON.stringify(sentB));
  await assertDistinct(w.stateDir, 'after B');
  assert.equal(readRecord(w, a.planId).nonceReservation, undefined);
  assert.equal((await w.outgoing()).length, 1);
});
