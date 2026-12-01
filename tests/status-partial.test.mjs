// Review round 4, invariant I3: topup_status reports everything it learned and names what it could
// not learn. A failure of one source (the RPC node, the exchange, missing credentials) still
// returns the hash, the explorer link and every other source's result, plus `unavailable` naming
// the failed part and its error. The status is the most specific one supported by what was read,
// never `failed` unless a receipt explicitly reverted. On 8cc130c an exchange error after a mined
// Bybit top-up answered EXCHANGE_ERROR and dropped the receipt it had read (R2-7), and an RPC error
// answered RPC_UNAVAILABLE without asking the exchange.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bybitDeposit } from './fakes.mjs';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

/** A mined Bybit top-up on BSC (behind the RPC proxy) and a status call for it. */
async function minedBybit(t) {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const { planId } = (await prepare(session, { exchange: 'bybit', amount: '2' })).answer.plan;
  const sent = (await confirm(session, planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  await w.outgoing();
  const status = async (on = session) => body(await on.call('topup_status', { planId }));
  return { w, session, planId, sent, status };
}

function assertKeepsTransaction(answer, sent) {
  assert.equal(answer.txHash, sent.txHash, JSON.stringify(answer));
  assert.equal(answer.explorer, sent.explorer);
  assert.notEqual(answer.status, 'failed');
  assert.notEqual(answer.nothingSent, true);
  assert.doesNotMatch(JSON.stringify(answer), /nothing was sent|nothing sent|not sent/i);
}

function unavailablePart(answer, part) {
  return (answer.unavailable ?? []).find((entry) => entry.part === part);
}

test('status: the exchange cannot be read after a mined Bybit top-up -> the receipt, hash and the exchange error (R2-7)', async (t) => {
  const { w, sent, status } = await minedBybit(t);
  w.clients.bybit.state.error = { message: 'bybit is down for maintenance' };
  const answer = await status();
  assertKeepsTransaction(answer, sent);
  assert.equal(answer.status, 'unknown');
  assert.equal(answer.error, undefined, 'no top-level error: a status was read');
  assert.equal(answer.onChain.mined, true);
  assert.equal(answer.onChain.success, true);
  assert.match(answer.onChain.blockNumber, /^\d+$/);
  const failed = unavailablePart(answer, 'exchange');
  assert.equal(failed.error, 'EXCHANGE_ERROR');
  assert.match(failed.message, /maintenance/);
  assert.equal(unavailablePart(answer, 'rpc'), undefined);
  assert.match(answer.message, /receipt status success/);
  assert.match(answer.message, /not verified/);
});

test('status: the RPC node cannot be read -> the exchange record still decides, with the RPC error named', async (t) => {
  const { w, sent, status } = await minedBybit(t);
  w.proxy.fault = 'down';
  const pending = await status();
  assertKeepsTransaction(pending, sent);
  assert.equal(pending.status, 'unknown');
  assert.equal(pending.onChain, null);
  assert.equal(unavailablePart(pending, 'rpc').error, 'RPC_UNAVAILABLE');
  assert.equal(unavailablePart(pending, 'exchange'), undefined);
  assert.match(pending.message, /lists no deposit/);
  w.clients.bybit.state.deposits = [bybitDeposit({ txID: sent.txHash, status: 3 })];
  const credited = await status();
  assertKeepsTransaction(credited, sent);
  assert.equal(credited.status, 'credited', JSON.stringify(credited));
  assert.equal(credited.amount, '2');
  assert.equal(unavailablePart(credited, 'rpc').error, 'RPC_UNAVAILABLE');
});

test('status: neither the RPC node nor the exchange can be read -> unknown with the hash and both errors', async (t) => {
  const { w, sent, status } = await minedBybit(t);
  w.proxy.fault = 'down';
  w.clients.bybit.state.error = { message: 'bybit is down for maintenance' };
  const answer = await status();
  assertKeepsTransaction(answer, sent);
  assert.equal(answer.status, 'unknown');
  assert.equal(answer.error, undefined);
  assert.equal(unavailablePart(answer, 'rpc').error, 'RPC_UNAVAILABLE');
  assert.equal(unavailablePart(answer, 'exchange').error, 'EXCHANGE_ERROR');
});

test('status: no exchange credentials and the RPC node down -> CREDENTIALS_NEEDED with the hash and the RPC error (D3 kept)', async (t) => {
  const { w, sent, status } = await minedBybit(t);
  const fresh = await w.open({ withDoppler: false });
  const needed = await status(fresh);
  assert.equal(needed.error, 'CREDENTIALS_NEEDED', JSON.stringify(needed));
  assertKeepsTransaction(needed, sent);
  assert.equal(needed.onChain.success, true, 'the receipt read before the credential request');
  w.proxy.fault = 'down';
  const both = await status(fresh);
  assert.equal(both.error, 'CREDENTIALS_NEEDED', JSON.stringify(both));
  assertKeepsTransaction(both, sent);
  assert.equal(both.onChain, null);
  assert.equal(unavailablePart(both, 'rpc').error, 'RPC_UNAVAILABLE');
  assert.match(both.awaiting, /Bybit/);
});
