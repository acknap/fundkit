// Repair round 6, topup_status after a mined top-up (real confirm through anvil, RPC proxy):
// - E5: a deposit history without a well-formed rows array (Bybit `{"retCode":0,"result":{}}`,
//   Binance a list holding a non-record) is an unreadable exchange, never "no deposit": beside a
//   reverted receipt the answer is `unknown` with the hash and the read error, never `failed`. On
//   ed50302 Bybit's missing rows were read as an empty history and the answer was `failed … no USDT
//   moved`.
// - E6: a node that withholds the receipt but returns the transaction mined in a block: the answer
//   keeps the block number and says the receipt is not available from this node and the execution
//   outcome is unknown; never "not mined". On ed50302 it said `mined: false` and "not mined yet, so
//   the exchange cannot list it".
// - R1-a: without exchange credentials, a reverted receipt from one node is reported neutrally: one
//   node's receipt alone does not prove the transfer failed, and the exchange was not read. On
//   ed50302 it said "receipt status reverted (the transfer failed on-chain)".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

async function mined(t, exchange) {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  const { planId } = (await prepare(session, { exchange, amount: '2' })).answer.plan;
  const sent = (await confirm(session, planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  await w.outgoing();
  const status = async (on = session) => body(await on.call('topup_status', { planId }));
  const block = (await status()).onChain.blockNumber;
  assert.match(block, /^\d+$/, 'the receipt names the block');
  return { w, session, sent, status, block };
}

function assertUnknownWithHash(answer, sent) {
  assert.equal(answer.status, 'unknown', JSON.stringify(answer));
  assert.equal(answer.txHash, sent.txHash);
  assert.equal(answer.explorer, sent.explorer);
  assert.doesNotMatch(JSON.stringify(answer), /no USDT moved|nothing was sent/);
}

test('E5: Bybit history {"retCode":0,"result":{}} beside a reverted receipt -> unknown with the hash and the read error, never failed', async (t) => {
  const { w, sent, status } = await mined(t, 'bybit');
  w.proxy.fault = 'receiptStatus';
  w.proxy.receiptStatus = '0x0';
  const client = w.clients.bybit;
  const original = client.privateGetV5AssetDepositQueryRecord;
  for (const result of [{}, { rows: null, nextPageCursor: '' }, { nextPageCursor: '' }]) {
    client.privateGetV5AssetDepositQueryRecord = async () => ({ retCode: 0, retMsg: 'success', result });
    const answer = await status();
    assertUnknownWithHash(answer, sent);
    assert.equal(answer.onChain.reverted, true);
    const read = answer.unavailable?.find((entry) => entry.part === 'exchange');
    assert.equal(read?.error, 'BAD_RESPONSE', JSON.stringify(answer));
    assert.match(read.message, /rows/);
    assert.match(answer.message, /could not be read/);
  }
  // A valid empty history beside the reverted receipt is still `failed`.
  client.privateGetV5AssetDepositQueryRecord = original;
  const failed = await status();
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
});

test('E5: Binance history that is not a list of records beside a reverted receipt -> unknown with the hash and the read error, never failed', async (t) => {
  const { w, sent, status } = await mined(t, 'binance');
  w.proxy.fault = 'receiptStatus';
  w.proxy.receiptStatus = '0x0';
  const client = w.clients.binance;
  const original = client.sapiGetCapitalDepositHisrec;
  for (const page of [{}, { rows: [] }, [null], [1]]) {
    client.sapiGetCapitalDepositHisrec = async () => page;
    const answer = await status();
    assertUnknownWithHash(answer, sent);
    const read = answer.unavailable?.find((entry) => entry.part === 'exchange');
    assert.equal(read?.error, 'BAD_RESPONSE', `${JSON.stringify(page)}: ${JSON.stringify(answer)}`);
  }
  client.sapiGetCapitalDepositHisrec = original;
  assert.equal((await status()).status, 'failed');
});

test('E6: receipt withheld, transaction mined in block N -> the block is kept, outcome unknown, never "not mined"', async (t) => {
  const { w, session, sent, status, block } = await mined(t, 'binance');
  w.proxy.fault = 'receiptWithheld';
  const words = new RegExp(
    `mined in block ${block}, receipt not available from this node, execution outcome unknown`,
  );
  const check = (answer, label) => {
    assert.equal(answer.txHash, sent.txHash, label);
    assert.equal(answer.onChain?.mined, true, `${label}: ${JSON.stringify(answer)}`);
    assert.equal(answer.onChain.receiptVisible, false, label);
    assert.equal(answer.onChain.blockNumber, block, label);
    assert.match(answer.message, words, `${label}: ${answer.message}`);
    assert.doesNotMatch(JSON.stringify(answer), /not mined/i, label);
    assert.notEqual(answer.status, 'failed', label);
  };
  // The exchange lists nothing yet.
  const none = await status();
  check(none, 'exchange read, no record');
  assert.equal(none.status, 'unknown');
  // The exchange cannot be read.
  w.clients.binance.state.error = { message: 'binance is down' };
  const unreadable = await status();
  check(unreadable, 'exchange unreadable');
  assert.equal(unreadable.status, 'unknown');
  delete w.clients.binance.state.error;
  // No exchange credentials in this session.
  const fresh = await w.open({ withDoppler: false });
  const needed = await status(fresh);
  assert.equal(needed.error, 'CREDENTIALS_NEEDED', JSON.stringify(needed));
  check(needed, 'no credentials');
  assert.ok(session);
});

test('R1-a: without exchange credentials, a reverted receipt is reported neutrally: one node, exchange not read', async (t) => {
  const { w, sent, status, block } = await mined(t, 'bybit');
  w.proxy.fault = 'receiptStatus';
  w.proxy.receiptStatus = '0x0';
  const fresh = await w.open({ withDoppler: false });
  const answer = await status(fresh);
  assert.equal(answer.error, 'CREDENTIALS_NEEDED', JSON.stringify(answer));
  assert.equal(answer.txHash, sent.txHash);
  assert.equal(answer.onChain.reverted, true);
  assert.doesNotMatch(answer.message, /the transfer failed|failed on-chain|no USDT moved/, answer.message);
  assert.match(
    answer.message,
    new RegExp(`this RPC node's receipt says the transaction reverted \\(block ${block}\\)`),
  );
  assert.match(answer.message, /alone does not prove/);
  assert.match(answer.message, /Bybit .*not (been )?read/);
});
