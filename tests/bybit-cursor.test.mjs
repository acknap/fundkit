// Repair round 9, H3: a full Bybit deposit-records page (50 rows) without a match whose
// `nextPageCursor` is omitted or null gives no valid continuation and is not Bybit's documented
// end-of-history value (an empty string), so the search is incomplete (HISTORY_INCOMPLETE), never
// a completed negative search. On 8635090 an omitted or null cursor was taken as the end of the
// history: beside a reverted receipt, topup_status answered `failed` while page two held the credit.
// Control: with a valid cursor, page two is read and its credited record is found.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bybitDeposit } from './fakes.mjs';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const OTHER = `0x${'cd'.repeat(32)}`;

async function reverted(t) {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const { planId } = (await prepare(session, { exchange: 'bybit', amount: '2' })).answer.plan;
  const sent = (await confirm(session, planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  await w.outgoing();
  w.proxy.fault = 'receiptStatus';
  w.proxy.receiptStatus = '0x0';
  const status = async () => body(await session.call('topup_status', { planId }));
  return { w, sent, status };
}

/**
 * Bybit's records endpoint where the txID filter finds nothing, page one is 50 other deposits with
 * `cursor` as its nextPageCursor (the key left out when `cursor` is undefined), and the page
 * requested with cursor "p2" holds this transaction's credited record.
 */
function pagedHistory(client, txHash, cursor) {
  const calls = [];
  client.privateGetV5AssetDepositQueryRecord = async (params) => {
    calls.push(params);
    if (params.txID) return { retCode: 0, retMsg: 'success', result: { rows: [], nextPageCursor: '' } };
    if (params.cursor === 'p2') {
      return {
        retCode: 0,
        retMsg: 'success',
        result: { rows: [bybitDeposit({ txID: txHash, amount: '2', status: 3 })], nextPageCursor: '' },
      };
    }
    const rows = Array.from({ length: 50 }, () => bybitDeposit({ txID: OTHER }));
    return {
      retCode: 0,
      retMsg: 'success',
      result: { rows, ...(cursor === undefined ? {} : { nextPageCursor: cursor }) },
    };
  };
  return calls;
}

for (const [name, cursor] of [
  ['omitted', undefined],
  ['null', null],
]) {
  test(`H3: a full Bybit page without a match and with the cursor ${name} -> unknown with HISTORY_INCOMPLETE, never failed`, async (t) => {
    const { w, sent, status } = await reverted(t);
    pagedHistory(w.clients.bybit, sent.txHash, cursor);
    const answer = await status();
    assert.notEqual(answer.status, 'failed', JSON.stringify(answer));
    assert.equal(answer.status, 'unknown', JSON.stringify(answer));
    assert.equal(answer.txHash, sent.txHash);
    const exchange = answer.unavailable?.find((entry) => entry.part === 'exchange');
    assert.equal(exchange?.error, 'HISTORY_INCOMPLETE', JSON.stringify(answer));
    assert.match(exchange.message, /nextPageCursor/);
  });
}

test('H3 control: a full Bybit page with a valid cursor -> page two is read and its credited record is found', async (t) => {
  const { w, sent, status } = await reverted(t);
  const calls = pagedHistory(w.clients.bybit, sent.txHash, 'p2');
  const answer = await status();
  assert.ok(
    calls.some((params) => params.cursor === 'p2'),
    'page two was requested',
  );
  assert.notEqual(answer.status, 'failed', JSON.stringify(answer));
  assert.equal(answer.exchangeRecord?.status, 'credited', JSON.stringify(answer));
  assert.equal(answer.unavailable, undefined, JSON.stringify(answer));
});
