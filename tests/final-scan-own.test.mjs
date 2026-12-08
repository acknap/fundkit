// Repair round 9, H1: decision 13's final pre-signing scan inspects every listed journal entry for
// damage, the current plan's own entry included; the current plan is left out only when the other
// plans are collected for nonce accounting. On 8635090 the scan skipped the current plan's entry
// before looking at its read result, so one EIO on the plan's own file during that scan was ignored
// and the plan was signed and broadcast. Spec v5: the final step before signing re-reads only this
// plan's own record; an unreadable record blocks its own plan, so the answer is PLAN_CORRUPT
// (possibly sent, with the journal warning naming the file), never "nothing sent", and nothing is
// signed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { confirm, prepare, world } from './world.mjs';

test("H1: an EIO on the current plan's own file at the re-read after the nonce reservation -> PLAN_CORRUPT, possibly sent, zero signer calls, zero broadcasts", async (t) => {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const counts = { signs: 0, broadcasts: 0, injected: 0 };
  const signer = session.app.credentials.signer();
  const sign = signer.signTransfer.bind(signer);
  signer.signTransfer = (...args) => {
    counts.signs += 1;
    return sign(...args);
  };
  w.proxy.onRequest = async (data) => {
    if (data.includes('eth_sendRawTransaction')) counts.broadcasts += 1;
  };
  const { plan } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
  const { journal } = session.app;
  const ownFile = path.join(journal.plansDir, `${plan.planId}.json`);
  // Armed once the nonce reservation is saved: the next read of the plan's own file (the final
  // scan's) fails once with EIO, as a failing disk would.
  let armed = false;
  const save = journal.save.bind(journal);
  journal.save = (record) => {
    const text = save(record);
    if (record.state === 'prepared' && record.nonceReservation) armed = true;
    return text;
  };
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function readFileSync(file, ...rest) {
    if (armed && file === ownFile) {
      armed = false;
      counts.injected += 1;
      throw Object.assign(new Error(`EIO: i/o error, read '${file}'`), { code: 'EIO' });
    }
    return read.call(this, file, ...rest);
  });
  const { answer } = await confirm(session, plan.planId);
  assert.equal(counts.injected, 1, 'the read failure was injected once, at the re-read');
  assert.equal(answer.error, 'PLAN_CORRUPT', JSON.stringify(answer));
  assert.equal(answer.possiblySent, true);
  assert.equal(answer.nothingSent, undefined);
  assert.match(answer.damage, /EIO/);
  assert.match(answer.message, new RegExp(`${plan.planId}\\.json`));
  assert.equal(counts.signs, 0, 'the signer was never called');
  assert.equal(counts.broadcasts, 0, 'nothing was broadcast');
  assert.equal(await w.hotTxCount(), 0);
  assert.equal((await w.outgoing()).length, 0, 'no transfer');
  assert.equal(journal.load(plan.planId).tx, undefined, 'nothing journaled as signed');
});
