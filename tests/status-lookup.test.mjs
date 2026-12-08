// Repair round 9, H5: when this RPC node shows no receipt and the transaction lookup itself fails,
// topup_status keeps the mining state unknown (`mined: null`) and says that the transaction could
// not be looked up. On 8635090 `mined: false` was set before the lookup and kept when it failed, and
// the message said "this RPC node shows no receipt and no transaction for this hash" (here, for a
// transaction that was mined).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

test('H5: no receipt and a failed transaction lookup -> mined null, "could not be looked up", never "no transaction"', async (t) => {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const { planId } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const sent = (await confirm(session, planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  assert.equal((await w.outgoing()).length, 1, 'the transfer is mined');
  w.proxy.fault = 'lookupFails';
  const answer = body(await session.call('topup_status', { planId }));
  assert.equal(answer.status, 'unknown', JSON.stringify(answer));
  assert.equal(answer.txHash, sent.txHash);
  assert.equal(answer.onChain?.mined, null, JSON.stringify(answer.onChain));
  assert.equal(answer.onChain.receiptVisible, false);
  assert.equal(answer.onChain.seenByNode, null);
  const rpc = answer.unavailable?.find((entry) => entry.part === 'rpc');
  assert.equal(rpc?.error, 'RPC_UNAVAILABLE', JSON.stringify(answer));
  assert.match(answer.message, /could not be looked up/);
  assert.doesNotMatch(answer.message, /no transaction for this hash/);
  assert.doesNotMatch(JSON.stringify(answer), /"mined":false/);
});
