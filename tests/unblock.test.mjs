// Review round 4, I7: a wallet held by an unresolved transaction refused at broadcast for the fee
// stays held (fundkit never re-sends or replaces it), the hold points to the README procedure
// "Unblocking a held wallet", and that procedure works: after adding gas, submitting the journaled
// raw transaction (as `cast publish` or an explorer would) resolves the old plan and frees the
// wallet. On 8cc130c the README had no such section and the hold did not point to one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { binanceDeposit } from './fakes.mjs';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const README = fileURLToPath(new URL('../README.md', import.meta.url));

test('unblocking a held wallet: the hold points to the README procedure, and following it frees the wallet', async (t) => {
  const readme = fs.readFileSync(README, 'utf8');
  assert.match(readme, /\*\*Unblocking a held wallet\.\*\*/);
  assert.match(readme, /tx\.raw/);
  assert.match(readme, /cast publish/);
  assert.match(readme, /with the nonce set by hand/);

  const w = await world(t);
  const session = await w.open();
  const { anvil } = w.chains.bsc;
  const earlier = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  await anvil.client.setBalance({ address: earlier.hotWallet, value: 0n });
  const refused = (await confirm(session, earlier.planId)).answer;
  assert.equal(refused.status, 'unknown', JSON.stringify(refused));
  const later = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const held = (await confirm(session, later.planId)).answer;
  assert.equal(held.error, 'EARLIER_TRANSFER_UNRESOLVED', JSON.stringify(held));
  assert.equal(held.blockingPlan.planId, earlier.planId);
  assert.match(held.message, /Unblocking a held wallet/);
  assert.match(held.unblock, /README\.md.*Unblocking a held wallet/);
  // Still held while nothing changes: fundkit never re-sends the earlier transaction itself.
  assert.equal((await confirm(session, later.planId)).answer.error, 'EARLIER_TRANSFER_UNRESOLVED');
  assert.equal(await w.hotTxCount(), 0);

  // The owner follows the README: add BNB, then submit the journaled raw transaction unchanged.
  await anvil.client.setBalance({ address: earlier.hotWallet, value: 10n ** 18n });
  const record = JSON.parse(
    fs.readFileSync(path.join(w.stateDir, 'plans', `${earlier.planId}.json`), 'utf8'),
  );
  const hash = await anvil.client.sendRawTransaction({ serializedTransaction: record.tx.raw });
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
