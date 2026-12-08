// Repair round 6 (arbiter's rulings on ed50302), decision 13 at the edges of the journal scan, as
// spec v5 changed it (a damaged record blocks only its own plan; every result of the three top-up
// tools carries `journalWarning` listing the damaged records):
// - E1: the plan's own record is read again after the confirm's last RPC wait (nonce, fees, gas
//   estimate) and immediately before the signer call: damaged meanwhile, it is not signed. Another
//   plan's record damaged meanwhile does not stop this plan, and the answer warns about it. On
//   ed50302 the last check preceded those calls.
// - E2: a plan-named entry in plans/ that cannot be read (a dangling symlink, a directory, a file
//   without read permission) is a damaged record: listed in the warning, possibly sent under its
//   plan id. On ed50302 a dangling symlink (ENOENT on read) was dropped by Journal#list.
// - E7: a readable record under another `.json` name in plans/ (for example a sent plan renamed to
//   backup.json) is a damaged record, and the warning carries its recorded transaction hash and the
//   fields that passed their checks. On ed50302 it named the file but carried no hash.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { body } from './helpers.mjs';
import { APPROVE, confirm, prepare, world } from './world.mjs';

function countSignatures(session) {
  const signer = session.app.credentials.signer();
  const counter = { signs: 0 };
  const sign = signer.signTransfer.bind(signer);
  signer.signTransfer = (...args) => {
    counter.signs += 1;
    return sign(...args);
  };
  return counter;
}

/** Count eth_sendRawTransaction requests through the BSC proxy (keeps any other onRequest hook). */
function countBroadcasts(w) {
  const counter = { broadcasts: 0, hook: null };
  w.proxy.onRequest = async (data) => {
    if (data.includes('eth_sendRawTransaction')) counter.broadcasts += 1;
    if (counter.hook) await counter.hook(data);
  };
  return counter;
}

const FAKE_ID = `tp-${'0'.repeat(31)}1`;

test("E1: this plan's record damaged during the nonce, fee or gas reads -> PLAN_CORRUPT, zero signer calls; another plan's -> this plan is sent once, with the warning", async (t) => {
  for (const method of ['eth_getTransactionCount', 'eth_getBlockByNumber', 'eth_estimateGas']) {
    for (const whose of ['another plan', 'this plan']) {
      await t.test(`${whose}, damaged during ${method}`, async (st) => {
        const w = await world(st, { rpcProxy: true });
        const session = await w.open({ walletLockWaitMs: 5_000 });
        const signatures = countSignatures(session);
        const sends = countBroadcasts(w);
        const { plan } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
        const other = (await prepare(session, { exchange: 'bybit', amount: '1', network: 'arbitrum' })).answer
          .plan;
        const victim = whose === 'this plan' ? plan.planId : other.planId;
        const file = path.join(w.stateDir, 'plans', `${victim}.json`);
        let fired = 0;
        // Armed only after approval: the reads under test run after the card.
        w.answers.elicit = () => {
          sends.hook = async (data) => {
            if (fired === 0 && data.includes(`"${method}"`)) {
              fired += 1;
              const text = fs.readFileSync(file, 'utf8');
              fs.writeFileSync(file, text.slice(0, Math.floor(text.length / 2)));
            }
          };
          return APPROVE();
        };
        const { answer } = await confirm(session, plan.planId);
        assert.equal(fired, 1, `the record was damaged during ${method}`);
        assert.ok(
          answer.journalWarning?.damagedRecords.some((record) => record.file === `${victim}.json`),
          JSON.stringify(answer),
        );
        if (whose === 'this plan') {
          assert.equal(answer.error, 'PLAN_CORRUPT', JSON.stringify(answer));
          assert.equal(answer.possiblySent, true);
          assert.equal(signatures.signs, 0, 'the signer was never called');
          assert.equal(sends.broadcasts, 0, 'nothing was broadcast');
          assert.equal(await w.hotTxCount('bsc'), 0);
          assert.equal((await w.outgoing('bsc')).length, 0);
        } else {
          assert.equal(answer.status, 'sent', JSON.stringify(answer));
          assert.equal(signatures.signs, 1);
          assert.equal(sends.broadcasts, 1);
          assert.equal(await w.hotTxCount('bsc'), 1);
          assert.equal((await w.outgoing('bsc')).length, 1);
        }
      });
    }
  }
});

/** Ways a plan-named entry in plans/ can exist without being readable. */
const UNREADABLE = {
  'a dangling symlink': (file) => fs.symlinkSync(path.join(path.dirname(file), 'no-such-target.json'), file),
  'a directory': (file) => fs.mkdirSync(file),
  'a file without read permission': (file) => {
    fs.writeFileSync(file, '{"version":1}\n');
    fs.chmodSync(file, 0o000);
  },
};

test('E2: a plan-named entry that cannot be read is a damaged record: listed in the warning, possibly sent; plans on both chains are sent', async (t) => {
  assert.notEqual(process.getuid?.(), 0, 'run the tests as a non-root user (root reads any file)');
  for (const [name, make] of Object.entries(UNREADABLE)) {
    await t.test(name, async (st) => {
      const w = await world(st);
      const session = await w.open();
      const signatures = countSignatures(session);
      const bsc = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan.planId;
      const arbitrum = (await prepare(session, { exchange: 'bybit', amount: '1', network: 'arbitrum' }))
        .answer.plan.planId;
      const cards = session.cards.length;
      const file = path.join(w.stateDir, 'plans', `${FAKE_ID}.json`);
      make(file);
      const violations = [];
      for (const [label, planId] of [
        ['BSC', bsc],
        ['Arbitrum', arbitrum],
      ]) {
        const answer = body(await session.call('topup_confirm', { planId }));
        const named = (answer.journalWarning?.damagedRecords ?? []).find(
          (record) => record.file === `${FAKE_ID}.json` && record.planId === FAKE_ID,
        );
        if (answer.status !== 'sent' || !named) violations.push(`${label}: ${JSON.stringify(answer)}`);
      }
      // The plan id itself is possibly sent, never unknown to the journal or "nothing sent".
      const status = body(await session.call('topup_status', { planId: FAKE_ID }));
      if (status.error !== 'PLAN_CORRUPT' || status.possiblySent !== true || status.nothingSent) {
        violations.push(`status: ${JSON.stringify(status)}`);
      }
      assert.deepEqual(violations, []);
      assert.equal(signatures.signs, 2, 'each plan signed once');
      assert.equal(session.cards.length, cards + 2, 'one card per plan');
      assert.equal(await w.hotTxCount('bsc'), 1);
      assert.equal(await w.hotTxCount('arbitrum'), 1);
      // Once the entry is gone, the warning is gone.
      if (!fs.lstatSync(file).isSymbolicLink()) fs.chmodSync(file, 0o700);
      fs.rmSync(file, { recursive: true, force: true });
      const after = body(await session.call('topup_status', { planId: bsc }));
      assert.equal(after.journalWarning, undefined, JSON.stringify(after));
    });
  }
});

test('E7: a sent record renamed to plans/backup.json is a damaged record: the warning carries its recorded hash and verified fields; another plan is sent', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const sentPlan = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const sent = (await confirm(session, sentPlan.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  const plans = path.join(w.stateDir, 'plans');
  fs.renameSync(path.join(plans, `${sentPlan.planId}.json`), path.join(plans, 'backup.json'));
  const signatures = countSignatures(session);
  const next = (await prepare(session, { exchange: 'bybit', amount: '1', network: 'arbitrum' })).answer.plan;
  const answer = (await confirm(session, next.planId)).answer;
  assert.equal(answer.status, 'sent', JSON.stringify(answer));
  const record = answer.journalWarning.damagedRecords.find((entry) => entry.file === 'backup.json');
  assert.ok(record, JSON.stringify(answer.journalWarning));
  assert.equal(record.planId, undefined, 'a file not named as a plan names no plan id');
  assert.equal(record.recordedTxHash, sent.txHash, JSON.stringify(record));
  assert.ok(
    record.damagedFields.some((entry) => entry.field === 'file' && /not named/.test(entry.problem)),
    JSON.stringify(record.damagedFields),
  );
  assert.equal(record.verified?.planId, sentPlan.planId, JSON.stringify(record));
  assert.equal(record.verified?.network, 'bsc');
  assert.equal(record.verified?.depositAddress, sentPlan.depositAddress.address);
  assert.equal(record.journalState, 'broadcast');
  assert.match(answer.journalWarning.message, /backup\.json/);
  assert.equal(signatures.signs, 1);
  assert.equal(await w.hotTxCount('arbitrum'), 1);
});
