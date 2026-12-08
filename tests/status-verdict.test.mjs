// Review round 5, R2-4 and R1 (exchange-side failure): topup_status always reads the exchange too
// (I3). `failed` only when the receipt explicitly reverted AND the exchange was
// read and lists no deposit with the hash. A reverted receipt beside an exchange record, or with the
// exchange unreadable, is `unknown` with both shown. An exchange that rejected or rolled back a
// deposit (Binance 2, Bybit 4 / 70011) is `held` with its own text and a plain note, never `failed`.
// On 9dcf021 a reverted receipt returned `failed` before the exchange was read, and an exchange
// rejection beside a successful receipt was `failed` with no reason.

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

test('a reverted receipt: the exchange is still read; credited there -> unknown with both; nothing listed -> failed; unreadable -> unknown', async (t) => {
  const { w, sent, status } = await mined(t, 'binance');
  w.proxy.fault = 'receiptStatus';
  w.proxy.receiptStatus = '0x0';

  w.clients.binance.state.deposits = [binanceDeposit({ txId: sent.txHash, status: 1, amount: '2' })];
  const contradiction = await status();
  assert.equal(contradiction.status, 'unknown', JSON.stringify(contradiction));
  assert.equal(contradiction.txHash, sent.txHash);
  assert.equal(contradiction.onChain.success, false);
  assert.equal(contradiction.onChain.reverted, true);
  assert.equal(contradiction.exchangeRecord.status, 'credited');
  assert.equal(contradiction.exchangeRecord.amount, '2');
  assert.match(contradiction.message, /reverted/);
  assert.match(contradiction.message, /credited/);
  assert.match(contradiction.message, /contradict/);
  assert.doesNotMatch(JSON.stringify(contradiction), /no USDT moved/);

  w.clients.binance.state.deposits = [binanceDeposit({ txId: sent.txHash, status: 0, amount: '2' })];
  const pendingThere = await status();
  assert.equal(pendingThere.status, 'unknown', JSON.stringify(pendingThere));
  assert.equal(pendingThere.exchangeRecord.status, 'pending');

  w.clients.binance.state.deposits = [];
  const failed = await status();
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
  // Repair round 7, X1: the reason says what the receipt reports, never "no USDT moved".
  assert.equal(
    failed.reason,
    'the receipt for this hash reports the transaction reverted; verify on the explorer link',
  );
  assert.match(failed.exchange, /lists no deposit/);

  w.clients.binance.state.error = { message: 'binance is down' };
  const unreadable = await status();
  assert.equal(unreadable.status, 'unknown', JSON.stringify(unreadable));
  assert.equal(unreadable.onChain.reverted, true);
  assert.equal(unreadable.unavailable.find((entry) => entry.part === 'exchange').error, 'EXCHANGE_ERROR');
  assert.match(unreadable.message, /reverted/);
});

test('an exchange that rejected or rolled back a mined deposit is held with its own text and a plain note, never failed', async (t) => {
  const binance = await mined(t, 'binance');
  binance.w.clients.binance.state.deposits = [binanceDeposit({ txId: binance.sent.txHash, status: 2 })];
  const rejected = await binance.status();
  assert.equal(rejected.status, 'held', JSON.stringify(rejected));
  assert.equal(rejected.exchangeStatus.text, 'rejected');
  assert.equal(rejected.onChain.success, true);
  assert.match(rejected.exchangeNote, /left the hot wallet on-chain/);
  assert.match(rejected.exchangeNote, /rejected or rolled back/);
  // Without a visible receipt, the note does not claim the USDT left the wallet.
  binance.w.proxy.fault = 'noReceipt';
  const noReceipt = await binance.status();
  assert.equal(noReceipt.status, 'held', JSON.stringify(noReceipt));
  assert.match(noReceipt.exchangeNote, /rejected or rolled back/);
  assert.doesNotMatch(noReceipt.exchangeNote, /left the hot wallet on-chain/);

  for (const code of [4, 70011]) {
    const bybit = await mined(t, 'bybit');
    bybit.w.clients.bybit.state.deposits = [bybitDeposit({ txID: bybit.sent.txHash, status: code })];
    const answer = await bybit.status();
    assert.equal(answer.status, 'held', `${code}: ${JSON.stringify(answer)}`);
    assert.match(answer.exchangeStatus.text, /failed|rolled back/);
    assert.match(answer.exchangeNote, /left the hot wallet on-chain/);
  }
});

test('a credited deposit without a readable amount: credited with amount null and the reason, never "undefined" (R2-5)', async (t) => {
  const { w, sent, status } = await mined(t, 'binance');
  const row = binanceDeposit({ txId: sent.txHash, status: 1 });
  delete row.amount;
  w.clients.binance.state.deposits = [row];
  const answer = await status();
  assert.equal(answer.status, 'credited', JSON.stringify(answer));
  assert.equal(answer.amount, null);
  assert.match(answer.amountUnavailable, /amount is missing/);
  assert.doesNotMatch(JSON.stringify(answer), /"undefined"|"null"/);
});
