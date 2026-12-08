// Repair round 8, G4: topup_status searches the exchange deposit history over every permitted
// interval from the plan's creation (minus the lookup margin) through the time of the lookup, in
// each venue's documented maximum window (Bybit under 30 days, Binance under 90 days), paging within
// each. On c6ff89f every status call searched only the first window after the plan's creation
// (ending at the real clock, never later), so a matching 2 USDT credit 31 days after a Bybit plan
// (91 days after a Binance plan) was `pending` "lists no deposit with this transaction hash yet",
// and with a conflicting reverted receipt it was `failed`. When the request budget runs out before
// every interval is searched, the search is HISTORY_INCOMPLETE, never a completed negative.
//
// The fake exchanges (tests/fakes.mjs) filter by [startTime, endTime] and refuse a window over
// the venue's maximum, like the real APIs; `state.now` is the exchange's clock and the test clock
// (`w.clock.offsetMs`) is fundkit's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { binanceDeposit, bybitDeposit } from './fakes.mjs';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const DAY = 24 * 60 * 60_000;
const OTHER = `0x${'cd'.repeat(32)}`;
const HISTORY_METHOD = {
  binance: 'sapiGetCapitalDepositHisrec',
  bybit: 'privateGetV5AssetDepositQueryRecord',
};
/** A credit `days` days after the plan, as each exchange's fake history row. */
const LATE = {
  binance: (txHash, at) => binanceDeposit({ txId: txHash, amount: '2', status: 1, insertTime: at }),
  bybit: (txHash, at) => bybitDeposit({ txID: txHash, amount: '2', status: 3, successAt: at }),
};

/** A sent 2 USDT plan on `exchange`, then fundkit's and the exchange's clocks moved `days` ahead. */
async function sentPlan(t, exchange, days) {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const { planId } = (await prepare(session, { exchange, amount: '2' })).answer.plan;
  const sent = (await confirm(session, planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  await w.outgoing();
  const later = Date.now() + days * DAY;
  w.clock.offsetMs = days * DAY;
  const client = w.clients[exchange];
  client.state.now = later;
  const method = client[HISTORY_METHOD[exchange]].bind(client);
  const requests = [];
  client[HISTORY_METHOD[exchange]] = (params) => {
    requests.push(params);
    return method(params);
  };
  const status = async () => body(await session.call('topup_status', { planId }));
  return { w, sent, status, later, client, requests };
}

/** Every request window is within the venue's documented maximum (the fakes refuse larger ones). */
function assertWindows(requests, maxDays) {
  for (const params of requests) {
    assert.ok(Number.isFinite(params.startTime) && Number.isFinite(params.endTime), JSON.stringify(params));
    assert.ok(params.endTime - params.startTime < maxDays * DAY, JSON.stringify(params));
  }
}

for (const [exchange, days, maxDays] of [
  ['bybit', 31, 30],
  ['binance', 91, 90],
]) {
  test(`G4: a ${exchange} credit ${days} days after the plan is found: credited, amount 2`, async (t) => {
    const { sent, status, later, client, requests } = await sentPlan(t, exchange, days);
    client.state.deposits = [LATE[exchange](sent.txHash, later - 60_000)];
    const answer = await status();
    assert.equal(answer.status, 'credited', JSON.stringify(answer));
    assert.equal(answer.amount, '2');
    assert.equal(answer.txHash, sent.txHash);
    assertWindows(requests, maxDays);
    // The windows cover the plan's creation through the lookup time.
    const ends = requests.map((params) => params.endTime);
    assert.ok(Math.max(...ends) >= later - 60_000, 'the last window reaches the lookup time');
  });

  test(`G4: a ${exchange} credit ${days} days after the plan beside a conflicting reverted receipt: unknown, showing the matching credit`, async (t) => {
    const { w, sent, status, later, client } = await sentPlan(t, exchange, days);
    client.state.deposits = [LATE[exchange](sent.txHash, later - 60_000)];
    w.proxy.fault = 'receiptStatus';
    w.proxy.receiptStatus = '0x0';
    const answer = await status();
    assert.equal(answer.status, 'unknown', JSON.stringify(answer));
    assert.equal(answer.exchangeRecord?.status, 'credited', JSON.stringify(answer));
    assert.equal(answer.exchangeRecord.amount, '2');
    assert.equal(answer.onChain?.reverted, true);
    assert.ok(w.proxy.rewritten > 0, 'the reverted receipt was served');
  });

  test(`G4: a ${exchange} search that runs out of its request budget is HISTORY_INCOMPLETE, never failed`, async (t) => {
    // 40 years after the plan: more permitted intervals than any sane request budget covers.
    const { w, sent, status, client, requests } = await sentPlan(t, exchange, 40 * 365);
    client.state.deposits = [LATE[exchange](OTHER, Date.now())];
    w.proxy.fault = 'receiptStatus';
    w.proxy.receiptStatus = '0x0';
    const answer = await status();
    assert.notEqual(answer.status, 'failed', JSON.stringify(answer));
    assert.equal(answer.status, 'unknown', JSON.stringify(answer));
    assert.equal(answer.txHash, sent.txHash);
    const exchangePart = answer.unavailable?.find((entry) => entry.part === 'exchange');
    assert.equal(exchangePart?.error, 'HISTORY_INCOMPLETE', JSON.stringify(answer));
    assert.match(exchangePart.message, /budget/);
    assert.ok(requests.length <= 200, `a sane request budget (${requests.length} requests)`);
    assertWindows(requests, maxDays);
    // Without the reverted receipt, the same search is not a completed negative either.
    w.proxy.fault = null;
    const plain = await status();
    assert.equal(
      plain.unavailable?.find((entry) => entry.part === 'exchange')?.error,
      'HISTORY_INCOMPLETE',
      JSON.stringify(plain),
    );
  });
}

test('G4: lookupWindows covers [since, until] with contiguous windows under the maximum', async () => {
  const { lookupWindows } = await import('../src/venues/common.mjs');
  const since = Date.UTC(2026, 0, 1);
  for (const [days, maxDays] of [
    [0.5, 30],
    [29.9, 30],
    [31, 30],
    [400, 30],
    [91, 90],
    [2000, 90],
  ]) {
    const until = since + days * DAY;
    const windows = lookupWindows(since, maxDays, until);
    assert.equal(windows[0].startTime, since);
    assert.equal(windows.at(-1).endTime, until);
    windows.forEach((window, i) => {
      assert.ok(window.endTime - window.startTime < maxDays * DAY, `${days}/${maxDays}: window ${i}`);
      assert.ok(window.endTime > window.startTime);
      if (i > 0) assert.equal(window.startTime, windows[i - 1].endTime, 'contiguous');
    });
  }
  assert.deepEqual(lookupWindows(undefined, 30), [{}], 'no since: the API default window');
});
