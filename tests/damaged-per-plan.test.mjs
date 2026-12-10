// Spec v5, decision 13 (rewritten): a plan record in plans/ that fails to read, fails to parse or
// fails its integrity checks blocks only its own plan. fundkit never signs or broadcasts for that plan
// again; topup_status and topup_confirm report it "possibly sent" (with the recorded hash, if any, the
// fields that passed and the damaged fields named), never "nothing sent"; every topup_prepare,
// topup_confirm and topup_status result carries a warning listing the damaged plan ids and file names.
// Other plans on the same or another wallet and chain proceed normally: no global halt.
// On b8f4f8e (spec v4) any damaged record held every confirm with JOURNAL_DAMAGED.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

/** `hash` with one hex digit changed. */
const flipped = (hash) => `${hash.slice(0, 10)}${hash[10] === 'f' ? 'e' : 'f'}${hash.slice(11)}`;

/** Damages of a sent plan's file: each changes it in place and returns the hash it still records. */
const DAMAGES = {
  'unreadable (a directory in place of the file)': (file) => {
    fs.rmSync(file);
    fs.mkdirSync(file);
    return null;
  },
  'unparsable (truncated)': (file) => {
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.slice(0, Math.floor(text.length / 2)));
    return undefined; // whatever survives the cut; not asserted
  },
  'hash mismatch (tx.hash is not the hash of tx.raw)': (file) => {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    record.tx.hash = flipped(record.tx.hash);
    fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    return record.tx.hash;
  },
};

/** The warning every top-up tool result must carry while `planId`'s record is damaged. */
function assertWarns(answer, planId, where) {
  const warning = answer.journalWarning;
  assert.ok(warning, `${where}: no journalWarning in ${JSON.stringify(answer)}`);
  const entry = warning.damagedRecords?.find((record) => record.planId === planId);
  assert.ok(entry, `${where}: the warning does not list ${planId}: ${JSON.stringify(warning)}`);
  assert.equal(entry.file, `${planId}.json`, where);
  assert.match(warning.message, new RegExp(planId), where);
  assert.match(warning.unblock, /docs\/troubleshooting\.md/, where);
}

for (const [name, damage] of Object.entries(DAMAGES)) {
  test(`v5 decision 13: a damaged record (${name}) blocks only its own plan; another plan on the same wallet and chain prepares, confirms and sends exactly once; the warning is on all three tools`, async (t) => {
    const w = await world(t);
    const session = await w.open();
    const damagedPlan = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
    const first = (await confirm(session, damagedPlan.planId)).answer;
    assert.equal(first.status, 'sent', JSON.stringify(first));
    const file = path.join(w.stateDir, 'plans', `${damagedPlan.planId}.json`);
    const recorded = damage(file);

    // Another plan from the same hot wallet on the same chain (BSC) proceeds normally.
    const planned = (await prepare(session, { exchange: 'bybit', amount: '2' })).answer;
    assert.equal(planned.status, 'planned', JSON.stringify(planned));
    assert.equal(planned.plan.network.key, 'bsc');
    assert.equal(planned.plan.hotWallet, damagedPlan.hotWallet);
    assertWarns(planned, damagedPlan.planId, 'topup_prepare');
    const sent = (await confirm(session, planned.plan.planId)).answer;
    assert.equal(sent.status, 'sent', JSON.stringify(sent));
    assertWarns(sent, damagedPlan.planId, 'topup_confirm (other plan)');
    assert.notEqual(sent.txHash, first.txHash);
    const again = (await confirm(session, planned.plan.planId)).answer;
    assert.equal(again.txHash, sent.txHash);
    assert.equal(again.already, true);
    const transfers = await w.outgoing();
    assert.equal(transfers.length, 2, 'the damaged plan once, the other plan exactly once');
    assert.equal(transfers[1].args.value, 2n * 10n ** 18n);
    assert.equal(await w.hotTxCount(), 2);

    // The damaged plan: its confirm signs and sends nothing; status and confirm say possibly sent.
    const repeated = (await confirm(session, damagedPlan.planId)).answer;
    const statusOf = body(await session.call('topup_status', { planId: damagedPlan.planId }));
    for (const [where, answer] of [
      ['topup_confirm (damaged plan)', repeated],
      ['topup_status (damaged plan)', statusOf],
    ]) {
      assert.equal(answer.error, 'PLAN_CORRUPT', `${where}: ${JSON.stringify(answer)}`);
      assert.equal(answer.possiblySent, true, where);
      assert.equal(answer.status, 'unknown', where);
      assert.equal(answer.nothingSent, undefined, where);
      assert.doesNotMatch(JSON.stringify(answer), /[Nn]othing (was )?sent/, where);
      assert.ok(answer.damagedFields.length > 0, where);
      if (recorded) assert.equal(answer.txHash, recorded, where);
      if (recorded === null) assert.equal(answer.txHash, undefined, where);
      assertWarns(answer, damagedPlan.planId, where);
    }
    assert.equal((await w.outgoing()).length, 2, 'the damaged plan was not signed or sent again');
    assert.equal(await w.hotTxCount(), 2);

    // The warning is on every result of the three tools, errors included.
    assertWarns(
      body(await session.call('topup_status', { planId: planned.plan.planId })),
      damagedPlan.planId,
      'topup_status (other plan)',
    );
    assertWarns(
      body(await session.call('topup_prepare', { exchange: 'kraken', amount: '1' })),
      damagedPlan.planId,
      'topup_prepare (refused)',
    );
    assertWarns(
      body(await session.call('topup_confirm', { planId: 'tp-nope' })),
      damagedPlan.planId,
      'topup_confirm (unknown plan)',
    );

    // Another chain proceeds normally too.
    const arbitrum = (await prepare(session, { exchange: 'binance', amount: '1', network: 'arbitrum' }))
      .answer;
    assert.equal((await confirm(session, arbitrum.plan.planId)).answer.status, 'sent');
    assert.equal((await w.outgoing('arbitrum')).length, 1);
  });
}

test('v5 decision 13: without a damaged record no result carries a warning', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const planned = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
  const sent = (await confirm(session, planned.plan.planId)).answer;
  const status = body(await session.call('topup_status', { planId: planned.plan.planId }));
  for (const answer of [planned, sent, status]) assert.equal(answer.journalWarning, undefined);
});

// A damaged record's transaction may still be broadcast and mined; an identical transaction (same
// amount, address, nonce and fees) signed for another plan would be that very transfer, claimed by
// two plans. It is refused (DUPLICATE_TRANSACTION), using only the hash the damaged record names (as
// journaled, or of its signed bytes): no wallet, chain or nonce is taken from it.
for (const [name, damage] of Object.entries({
  'tx.hash changed (the hash of its signed bytes matches)': (record) => ({
    ...record,
    tx: { ...record.tx, hash: flipped(record.tx.hash) },
  }),
  'a plan field changed (the journaled hash matches)': (record) => ({
    ...record,
    plan: { ...record.plan, hotWalletBalance: '1000000' },
  }),
})) {
  test(`v5 decision 13: a plan whose signed transaction is the one a damaged record names (${name}) -> DUPLICATE_TRANSACTION, nothing broadcast`, async (t) => {
    const w = await world(t, { broadcastFault: 'swallow' });
    const session = await w.open();
    const { plan } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
    const first = (await confirm(session, plan.planId)).answer;
    assert.equal(first.status, 'unknown', JSON.stringify(first));
    const file = path.join(w.stateDir, 'plans', `${plan.planId}.json`);
    fs.writeFileSync(file, `${JSON.stringify(damage(JSON.parse(fs.readFileSync(file, 'utf8'))), null, 2)}\n`);
    w.proxy.fault = null;
    let broadcasts = 0;
    w.proxy.onRequest = async (data) => {
      if (data.includes('eth_sendRawTransaction')) broadcasts += 1;
    };
    const same = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
    const answer = (await confirm(session, same.planId)).answer;
    assert.equal(answer.error, 'DUPLICATE_TRANSACTION', JSON.stringify(answer));
    assert.equal(answer.nothingSent, true);
    assert.match(answer.message, new RegExp(`${plan.planId}\\.json`));
    // Repair round 11: the message no longer says both "may have been sent already" and "Nothing was
    // sent". This confirm sent nothing; the identical transaction the damaged record names may
    // already have been sent.
    assert.doesNotMatch(answer.message, /Nothing was sent/);
    assert.match(
      answer.message,
      /This confirm sent nothing: its signature was discarded, never journaled or broadcast/,
    );
    assert.match(
      answer.message,
      new RegExp(
        `The identical transaction named by the damaged journal record ${plan.planId}\\.json may already have been sent`,
      ),
    );
    assertWarns(answer, plan.planId, 'topup_confirm (duplicate)');
    assert.equal(broadcasts, 0);
    assert.equal(await w.hotTxCount(), 0);
    // Another amount signs a different transaction, which is sent.
    const other = (await prepare(session, { exchange: 'binance', amount: '2' })).answer.plan;
    assert.equal((await confirm(session, other.planId)).answer.status, 'sent');
    assert.equal(broadcasts, 1);
  });
}

test('v5 decision 13: when plans/ cannot be listed, the result is kept and the warning says damaged records cannot be ruled out', async (t) => {
  const w = await world(t);
  const session = await w.open();
  const { journal } = session.app;
  const list = journal.list.bind(journal);
  let failing = false;
  journal.list = () => {
    if (failing) throw Object.assign(new Error('EIO: i/o error, scandir'), { code: 'EIO' });
    return list();
  };
  const planned = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
  failing = true;
  const status = body(await session.call('topup_status', { planId: planned.plan.planId }));
  failing = false;
  assert.equal(status.error, 'PLAN_NOT_SENT', JSON.stringify(status));
  assert.deepEqual(status.journalWarning.damagedRecords, []);
  assert.match(status.journalWarning.message, /could not be listed \(EIO/);
  assert.match(status.journalWarning.message, /cannot be ruled out/);
});
