// Follow-ups after slice 2 (spec v2): topup_status and topup_confirm answers.
// Decision 2: every held answer says the exchange holds it, that it usually clears by itself, and
// not to send again. Decision 7: deposit records without a transaction hash are skipped; when none
// matches, the answer names how many there were, and it is never `failed` while they exist.
// Decision 14: the reservation WALLET_BUSY carries the unblock pointer (tests/stale-reservation.test.mjs).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { binanceDeposit, bybitDeposit } from './fakes.mjs';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

async function mined(t, exchange) {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const { planId } = (await prepare(session, { exchange, amount: '2' })).answer.plan;
  const sent = (await confirm(session, planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  await w.outgoing();
  const status = async () => body(await session.call('topup_status', { planId }));
  return { w, sent, status };
}

test('decision 2: a held deposit carries the held note with the exchange and its status text', async (t) => {
  const binance = await mined(t, 'binance');
  binance.w.clients.binance.state.deposits = [binanceDeposit({ txId: binance.sent.txHash, status: 8 })];
  const held = await binance.status();
  assert.equal(held.status, 'held', JSON.stringify(held));
  assert.equal(
    held.exchangeNote,
    `held by Binance (${held.exchangeStatus.text}); this usually clears by itself; do not send again`,
  );
  // Bybit: a compliance hold whatever the status says.
  const bybit = await mined(t, 'bybit');
  bybit.w.clients.bybit.state.deposits = [
    bybitDeposit({ txID: bybit.sent.txHash, status: 3, travelRuleStatus: 2 }),
  ];
  const ruled = await bybit.status();
  assert.equal(ruled.status, 'held', JSON.stringify(ruled));
  assert.match(
    ruled.exchangeNote,
    /^held by Bybit \(success; travelRuleStatus 2: .*\); this usually clears by itself; do not send again$/,
  );
});

test('decision 7: records without a hash beside a reverted receipt: unknown with the note, never failed', async (t) => {
  const { w, status } = await mined(t, 'binance');
  w.proxy.fault = 'receiptStatus';
  w.proxy.receiptStatus = '0x0';
  w.clients.binance.state.deposits = [binanceDeposit({ txId: '' }), binanceDeposit({ txId: '  ' })];
  const answer = await status();
  assert.equal(answer.status, 'unknown', JSON.stringify(answer));
  assert.equal(answer.onChain.reverted, true);
  assert.equal(
    answer.exchangeNote,
    'Binance listed 2 deposit record(s) without a transaction hash; check them in its history',
  );
  assert.match(answer.message, /reverted/);
  // Without them, the same receipt is failed.
  w.clients.binance.state.deposits = [];
  const failed = await status();
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
  assert.equal(failed.exchangeNote, undefined);
});

test('decision 7: records without a hash beside a successful receipt: pending with the note', async (t) => {
  const { w, status } = await mined(t, 'binance');
  w.clients.binance.state.deposits = [binanceDeposit({ txId: '' })];
  const answer = await status();
  assert.equal(answer.status, 'pending', JSON.stringify(answer));
  assert.equal(
    answer.exchangeNote,
    'Binance listed 1 deposit record(s) without a transaction hash; check them in its history',
  );
  // A matching record decides as before.
  const { sent } = { sent: { txHash: answer.txHash } };
  w.clients.binance.state.deposits = [binanceDeposit({ txId: '' }), binanceDeposit({ txId: sent.txHash })];
  const credited = await status();
  assert.equal(credited.status, 'credited', JSON.stringify(credited));
  assert.equal(credited.exchangeNote, undefined);
});
