// Review round 4, I7: a wallet held by an unresolved transaction refused at broadcast for the fee
// stays held (fundkit never re-sends or replaces it), the hold points to the troubleshooting procedure
// "Unblocking a held wallet", and that procedure works: after adding gas, submitting the journaled
// raw transaction (as `cast publish` or an explorer would) resolves the old plan and frees the
// wallet. On 8cc130c the README had no such section and the hold did not point to one. Repair round
// 7 (F8): the owner submits only the signed bytes `fundkit inspect` prints for an intact record,
// after checking its verified fields.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { binanceDeposit } from './fakes.mjs';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const GUIDE = fileURLToPath(new URL('../docs/troubleshooting.md', import.meta.url));
const BIN = fileURLToPath(new URL('../bin/fundkit.mjs', import.meta.url));

test('unblocking a held wallet: the hold points to the troubleshooting procedure, and following it frees the wallet', async (t) => {
  const readme = fs.readFileSync(GUIDE, 'utf8');
  assert.match(readme, /^## Unblocking a held wallet$/m);
  assert.match(readme, /fundkit inspect <planId>/);
  assert.match(readme, /cast publish/);
  assert.match(readme, /with the nonce set by hand/);

  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const { anvil } = w.chains.bsc;
  const earlier = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  // Spec v3: prepare and the confirm gas recheck hold INSUFFICIENT_GAS without BNB, so the BNB is
  // withdrawn as the broadcast reaches the node, which refuses it for the fee; then it is refilled.
  w.proxy.onRequest = async (data) => {
    if (data.includes('eth_sendRawTransaction')) {
      await anvil.client.setBalance({ address: earlier.hotWallet, value: 0n });
    }
  };
  const refused = (await confirm(session, earlier.planId)).answer;
  w.proxy.onRequest = null;
  assert.equal(refused.status, 'unknown', JSON.stringify(refused));
  await anvil.client.setBalance({ address: earlier.hotWallet, value: 10n ** 18n });
  const later = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const held = (await confirm(session, later.planId)).answer;
  assert.equal(held.error, 'EARLIER_TRANSFER_UNRESOLVED', JSON.stringify(held));
  assert.equal(held.blockingPlan.planId, earlier.planId);
  assert.match(held.message, /Unblocking a held wallet/);
  assert.match(held.unblock, /docs\/troubleshooting\.md, section "Unblocking a held wallet"/);
  // Still held while nothing changes: fundkit never re-sends the earlier transaction itself.
  assert.equal((await confirm(session, later.planId)).answer.error, 'EARLIER_TRANSFER_UNRESOLVED');
  assert.equal(await w.hotTxCount(), 0);

  // The owner follows the procedure: add BNB (done above), read the record with `fundkit inspect`
  // (intact, its verified fields are the plan's and the blocking nonce), then submit its signed
  // bytes unchanged.
  const run = spawnSync(process.execPath, [BIN, 'inspect', earlier.planId], {
    env: { PATH: process.env.PATH, FUNDKIT_STATE_DIR: w.stateDir },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.intact, true);
  assert.equal(report.verified.signer, earlier.hotWallet);
  assert.equal(report.verified.nonce, held.blockingPlan.nonce);
  assert.equal(report.verified.recipient, earlier.depositAddress.address);
  assert.equal(report.verified.amountUnits, earlier.amountUnits);
  const record = JSON.parse(
    fs.readFileSync(path.join(w.stateDir, 'plans', `${earlier.planId}.json`), 'utf8'),
  );
  assert.equal(report.signedTransaction, record.tx.raw);
  const hash = await anvil.client.sendRawTransaction({ serializedTransaction: report.signedTransaction });
  assert.equal(hash, refused.txHash, 'the journaled transaction, same hash');
  await anvil.client.waitForTransactionReceipt({ hash });
  w.clients.binance.state.deposits = [binanceDeposit({ txId: hash, status: 1, amount: '1' })];
  const credited = body(await session.call('topup_status', { planId: earlier.planId }));
  assert.equal(credited.status, 'credited', JSON.stringify(credited));
  const sent = (await confirm(session, later.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  assert.equal((await anvil.client.getTransaction({ hash: sent.txHash })).nonce, 1);
  assert.equal((await w.outgoing()).length, 2);
});

// Review round 5, R2-8 and decision 13: the section "A damaged journal record" (now in docs/troubleshooting.md) is the
// owner's procedure. The hard case is a record that keeps only its transaction hash (no readable
// signed transaction, so no nonce), whose hash never gets a receipt: nothing on chain can ever
// resolve it. The owner checks the explorer, then moves the file out of plans/. Spec v5: the record
// blocks only its own plan, so other plans are sent meanwhile, with the warning pointing to the
// procedure; moving the record aside ends the warning. On 9dcf021 the README had no such procedure.
test('a damaged record holding only a hash: the warning points to the troubleshooting procedure, other plans are sent, and moving the record aside ends the warning', async (t) => {
  const readme = fs.readFileSync(GUIDE, 'utf8');
  const section = readme.slice(readme.indexOf('\n## A damaged journal record\n'));
  assert.ok(readme.includes('\n## A damaged journal record\n'), 'troubleshooting section');
  assert.match(section, /only its transaction hash/);
  assert.match(section, /never gets a receipt/);
  assert.match(section, /explorer/);
  assert.match(section, /set-aside/);
  assert.match(section, /mv /);

  const w = await world(t, { broadcastFault: 'swallow' });
  const session = await w.open();
  const earlier = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const unknown = (await confirm(session, earlier.planId)).answer;
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  w.proxy.fault = null;
  // The record loses its signed transaction: only the hash is left, and it is never mined.
  const plans = path.join(w.stateDir, 'plans');
  const file = path.join(plans, `${earlier.planId}.json`);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, `${JSON.stringify({ ...record, tx: { hash: record.tx.hash } }, null, 2)}\n`);
  const later = (await prepare(session, { exchange: 'binance', amount: '1', network: 'arbitrum' })).answer
    .plan;
  const sent = (await confirm(session, later.planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  assert.equal(sent.journalWarning.damagedRecords[0].planId, earlier.planId);
  assert.match(sent.journalWarning.unblock, /docs\/troubleshooting\.md, section "A damaged journal record"/);
  // The owner's check (step 1): topup_status of the damaged plan gives the recorded hash and
  // its explorer link; the explorer shows no such transaction (here: the node has no receipt).
  const status = body(await session.call('topup_status', { planId: earlier.planId }));
  assert.equal(status.error, 'PLAN_CORRUPT', JSON.stringify(status));
  assert.equal(status.txHash, unknown.txHash);
  assert.equal(status.explorer, `https://bscscan.com/tx/${unknown.txHash}`);
  assert.equal(
    await w.chains.bsc.anvil.client.getTransactionReceipt({ hash: unknown.txHash }).catch(() => null),
    null,
  );
  // The damaged plan itself stays possibly sent while nothing changes: a hash without a receipt
  // never resolves by itself.
  assert.equal((await confirm(session, earlier.planId)).answer.error, 'PLAN_CORRUPT');
  // A plan on BSC is sent too (another amount: the damaged record holds nothing that decides a nonce).
  const bsc = (await prepare(session, { exchange: 'binance', amount: '2' })).answer.plan;
  assert.equal((await confirm(session, bsc.planId)).answer.status, 'sent');
  // Step 3: move the record out of plans/ into set-aside/ (kept, never deleted).
  fs.mkdirSync(path.join(w.stateDir, 'set-aside'));
  fs.renameSync(file, path.join(w.stateDir, 'set-aside', `${earlier.planId}.json`));
  const after = body(await session.call('topup_status', { planId: bsc.planId }));
  assert.equal(after.journalWarning, undefined, JSON.stringify(after));
});
