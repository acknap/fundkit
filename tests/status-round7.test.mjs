// Repair round 7, topup_status after a mined top-up (real confirm through anvil, RPC proxy, fake
// exchange clients):
// - F4: a receipt is used only when its `transactionHash` is well-formed and equals the journaled
//   hash. On 670d068 a reverted receipt for another hash, with an empty exchange history, made the
//   plan `failed`. Now the RPC evidence is unavailable (the exchange's is still reported) and the
//   answer is never `failed`.
// - F5: an incomplete exchange history search (a Bybit row without `txID`, a cursor left at the page
//   cap, a full Binance page at the cap) beside a reverted receipt is an unread exchange: `unknown`
//   with HISTORY_INCOMPLETE under `unavailable`, never `failed`. On 670d068 each was `failed`.
//   Control: a completed negative search with a hash-matched reverted receipt is still `failed`.
// - X1: `failed` says "the receipt for this hash reports the transaction reverted; verify on the
//   explorer link"; no answer says "no USDT moved" (670d068 did).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { binanceDeposit, bybitDeposit } from './fakes.mjs';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const OTHER = `0x${'cd'.repeat(32)}`;
const FAILED_WORDS =
  'the receipt for this hash reports the transaction reverted; verify on the explorer link';

async function reverted(t, exchange) {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const { planId } = (await prepare(session, { exchange, amount: '2' })).answer.plan;
  const sent = (await confirm(session, planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  await w.outgoing();
  w.proxy.fault = 'receiptStatus';
  w.proxy.receiptStatus = '0x0';
  const status = async () => body(await session.call('topup_status', { planId }));
  return { w, sent, status };
}

function assertNotFailed(answer, sent, label) {
  assert.notEqual(answer.status, 'failed', `${label}: ${JSON.stringify(answer)}`);
  assert.equal(answer.txHash, sent.txHash, label);
  assert.doesNotMatch(JSON.stringify(answer), /no USDT moved/i, label);
}

test("F4: a reverted receipt carrying another hash is not this transaction's: RPC evidence unavailable, exchange still reported, never failed", async (t) => {
  const { w, sent, status } = await reverted(t, 'binance');
  w.proxy.receiptPatch = { transactionHash: OTHER };
  const none = await status();
  assertNotFailed(none, sent, 'other hash, exchange lists nothing');
  assert.equal(none.status, 'unknown');
  assert.equal(none.onChain, null, JSON.stringify(none));
  const rpc = none.unavailable?.find((entry) => entry.part === 'rpc');
  assert.equal(rpc?.error, 'RPC_RECEIPT_MISMATCH', JSON.stringify(none));
  assert.match(rpc.message, new RegExp(OTHER));
  // Malformed or missing transactionHash: the same.
  for (const patch of [{ transactionHash: '0x1234' }, { transactionHash: null }, { transactionHash: 7 }]) {
    w.proxy.receiptPatch = patch;
    const answer = await status();
    assertNotFailed(answer, sent, JSON.stringify(patch));
    assert.equal(answer.unavailable?.find((entry) => entry.part === 'rpc')?.error, 'RPC_RECEIPT_MISMATCH');
  }
  // The exchange's evidence is still reported.
  w.proxy.receiptPatch = { transactionHash: OTHER };
  w.clients.binance.state.deposits = [binanceDeposit({ txId: sent.txHash, status: 1, amount: '2' })];
  const credited = await status();
  assert.equal(credited.status, 'credited', JSON.stringify(credited));
  assert.equal(credited.unavailable?.find((entry) => entry.part === 'rpc')?.error, 'RPC_RECEIPT_MISMATCH');
  // The same hash in another letter case is this transaction's receipt: failed.
  w.clients.binance.state.deposits = [];
  w.proxy.receiptPatch = { transactionHash: `0x${sent.txHash.slice(2).toUpperCase()}` };
  assert.equal((await status()).status, 'failed');
});

test('F5: an incomplete Bybit history beside a reverted receipt is unknown with HISTORY_INCOMPLETE, never failed', async (t) => {
  const { w, sent, status } = await reverted(t, 'bybit');
  const { state } = w.clients.bybit;
  // (a) A row without txID (another deposit, or ours with its hash field lost).
  const row = bybitDeposit({ txID: OTHER, amount: '2' });
  delete row.txID;
  state.deposits = [row];
  const noId = await status();
  assertNotFailed(noId, sent, 'row without txID');
  assert.equal(noId.status, 'unknown');
  assert.equal(noId.unavailable?.find((entry) => entry.part === 'exchange')?.error, 'HISTORY_INCOMPLETE');
  // (b) A cursor on every page until the page cap.
  state.deposits = [];
  const client = w.clients.bybit;
  const original = client.privateGetV5AssetDepositQueryRecord;
  let pages = 0;
  client.privateGetV5AssetDepositQueryRecord = async (params) => {
    if (params.txID) return { retCode: 0, retMsg: 'success', result: { rows: [], nextPageCursor: '' } };
    pages += 1;
    return {
      retCode: 0,
      retMsg: 'success',
      result: { rows: [bybitDeposit({ txID: OTHER })], nextPageCursor: `c${pages}` },
    };
  };
  const capped = await status();
  assertNotFailed(capped, sent, 'cursor at the cap');
  assert.equal(capped.unavailable?.find((entry) => entry.part === 'exchange')?.error, 'HISTORY_INCOMPLETE');
  assert.equal(pages, 40);
  // Control: a completed negative search with this hash-matched reverted receipt is failed.
  client.privateGetV5AssetDepositQueryRecord = original;
  state.deposits = [bybitDeposit({ txID: OTHER })];
  const failed = await status();
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
  assert.equal(failed.reason, FAILED_WORDS);
});

test('F5: a Binance history whose pages are full up to the page cap beside a reverted receipt is unknown, never failed', async (t) => {
  const { w, sent, status } = await reverted(t, 'binance');
  const client = w.clients.binance;
  const original = client.sapiGetCapitalDepositHisrec;
  const full = Array.from({ length: 1000 }, () => binanceDeposit({ txId: OTHER }));
  let pages = 0;
  client.sapiGetCapitalDepositHisrec = async (params) => {
    if (params.txId) return [];
    pages += 1;
    return full;
  };
  const capped = await status();
  assertNotFailed(capped, sent, 'full pages at the cap');
  assert.equal(capped.status, 'unknown');
  assert.equal(capped.unavailable?.find((entry) => entry.part === 'exchange')?.error, 'HISTORY_INCOMPLETE');
  assert.equal(pages, 20);
  // Control: a last page that is not full completes the search: failed.
  client.sapiGetCapitalDepositHisrec = original;
  w.clients.binance.state.deposits = [binanceDeposit({ txId: OTHER })];
  const failed = await status();
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
  assert.equal(failed.reason, FAILED_WORDS);
});

test('X1: a reverted receipt is never "no USDT moved", on any path', async (t) => {
  const { w, sent, status } = await reverted(t, 'binance');
  const answers = {};
  answers.failed = await status();
  assert.equal(answers.failed.status, 'failed', JSON.stringify(answers.failed));
  assert.equal(answers.failed.reason, FAILED_WORDS);
  assert.equal(answers.failed.explorer, sent.explorer);
  w.clients.binance.state.deposits = [binanceDeposit({ txId: sent.txHash, status: 1, amount: '2' })];
  answers.contradiction = await status();
  w.clients.binance.state.deposits = [];
  w.clients.binance.state.error = { message: 'binance is down' };
  answers.unreadable = await status();
  delete w.clients.binance.state.error;
  const fresh = await w.open({ withDoppler: false });
  answers.noCredentials = body(await fresh.call('topup_status', { planId: answers.failed.planId }));
  for (const [name, answer] of Object.entries(answers)) {
    assert.doesNotMatch(
      JSON.stringify(answer),
      /no USDT moved|moved no USDT|should have moved no USDT/i,
      name,
    );
  }
});
