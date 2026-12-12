// Phase C, step 6: withdraw_prepare, withdraw_confirm and withdraw_status through the MCP server (decisions 1, 2,
// 6 and 7): the plan and its holds; the card outcomes (approved, declined, unanswered, expired); the checks after the
// approval in their order, the journal write before the one exchange call; the destination fixed to the signer's
// address (criterion 3); no resend after a second confirm or an MCP restart (criterion 4); status never sends.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TOOL_NAMES } from '../src/server.mjs';
import { withdrawalAnswer } from '../src/withdrawals/run.mjs';
import { inspectWithdrawal } from '../src/withdrawals/record.mjs';
import {
  body,
  connect,
  deliverSecret,
  FAKE_KEYS,
  privateDir,
  startFakeDoppler,
  testToken,
} from './helpers.mjs';
import { HOT_WALLET } from './withdraw-rig.mjs';
import { wiredVenue } from './wired.mjs';

const OTHER_WALLET = '0x70997970C51812dc3A010C7d01b3c79C79f8370F';
const ok = (data) => ({ code: '0', msg: '', data });
const SEND = 'POST /api/v5/asset/withdrawal';

/** An OKX client on a local transport (Arbitrum One only; clientId lookups). */
async function okxClient(state) {
  const { client, requests } = await wiredVenue('okx', {
    'GET /api/v5/account/config': ok([{ acctLv: '2' }]),
    'GET /api/v5/asset/balances': ok([{ ccy: 'USDT', availBal: '100', bal: '100' }]),
    'GET /api/v5/asset/currencies': () =>
      ok([
        {
          ccy: 'USDT',
          chain: 'USDT-Arbitrum One',
          canWd: true,
          fee: state.fee,
          minWd: '1',
          wdTickSz: '6',
          ctAddr: '',
          burningFeeRate: '',
        },
      ]),
    [SEND]: (request) => {
      state.onSend?.(request);
      state.history.push({
        wdId: String(state.history.length + 1),
        clientId: request.body.clientId,
        to: request.body.toAddr,
        amt: request.body.amt,
        chain: request.body.chain,
        state: '0',
        txId: '',
        fee: state.fee,
      });
      if (state.lose) throw new TypeError('fetch failed: socket hang up');
      return ok([{ wdId: String(state.history.length), clientId: request.body.clientId }]);
    },
    'GET /api/v5/asset/withdrawal-history': (request) =>
      state.historyFails
        ? {
            status: 503,
            text: JSON.stringify({ code: '50001', msg: 'Service temporarily unavailable', data: [] }),
          }
        : ok(state.history.filter((row) => row.clientId === request.query.clientId)),
  });
  client.enableRateLimit = false;
  return { client, requests };
}

/** A fundkit server with OKX keys from a fake Doppler, a fake signer whose address `wallet.address` sets. */
async function session(
  t,
  { state, elicit = null, stateDir = null, wallet = { address: HOT_WALLET }, now, connectKeys = true },
) {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets: FAKE_KEYS });
  const dir = stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-withdraw-tools-'));
  const okx = await okxClient(state);
  const cards = [];
  const s = await connect(
    {
      env: { FUNDKIT_DOPPLER_API: doppler.url, FUNDKIT_STATE_DIR: dir },
      startSigner: async () => ({
        get address() {
          return wallet.address;
        },
        close() {},
      }),
      makeExchangeClient: async () => okx.client,
      ...(now ? { now } : {}),
    },
    {
      elicit:
        elicit &&
        (async (params) => {
          cards.push(params);
          return elicit(params);
        }),
    },
  );
  t.after(async () => {
    await s.close();
    await doppler.close();
  });
  const call = async (name, args) => body(await s.call(name, args));
  if (connectKeys) {
    const started = await call('fundkit_credentials', { provider: 'doppler', exchanges: ['okx'] });
    const ready = await call('fundkit_secret_submit', {
      stepId: started.secretStep.stepId,
      file: deliverSecret(privateDir(), token),
    });
    assert.equal(ready.status, 'ready', JSON.stringify(ready));
  }
  const sends = () => okx.requests.filter((request) => `${request.method} ${request.path}` === SEND);
  return { s, call, cards, sends, dir, okx };
}

const approve = () => ({ action: 'accept', content: { decision: 'approve' } });
const fresh = (extra = {}) => ({ fee: '0.8', history: [], ...extra });

test('twelve tools; no withdrawal tool has an address input', async (t) => {
  assert.equal(TOOL_NAMES.length, 12);
  const { s } = await session(t, { state: fresh(), connectKeys: false });
  const { tools } = await s.client.listTools();
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(Object.keys(byName.withdraw_prepare.inputSchema.properties).sort(), [
    'amount',
    'exchange',
    'network',
  ]);
  assert.deepEqual(Object.keys(byName.withdraw_confirm.inputSchema.properties), ['withdrawalId']);
  assert.deepEqual(Object.keys(byName.withdraw_status.inputSchema.properties), ['withdrawalId']);
  for (const name of ['withdraw_prepare', 'withdraw_confirm', 'withdraw_status']) {
    assert.doesNotMatch(JSON.stringify(byName[name].inputSchema.properties), /address|toAddr|destination/i);
  }
});

test("prepare, approve: the checks run, the record is journaled before the one call, the address is the signer's", async (t) => {
  const state = fresh();
  let journaledFirst = null;
  const { call, cards, sends, dir } = await session(t, { state, elicit: approve });
  state.onSend = () => {
    const files = fs.readdirSync(path.join(dir, 'withdrawals')).filter((name) => name.endsWith('.json'));
    journaledFirst = files.map((name) =>
      JSON.parse(fs.readFileSync(path.join(dir, 'withdrawals', name), 'utf8')),
    );
  };
  // An address argument is not part of the tool: the plan and the request use the signer's address.
  const planned = await call('withdraw_prepare', { exchange: 'okx', amount: '5', address: OTHER_WALLET });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  assert.equal(planned.plan.hotWallet, HOT_WALLET);
  assert.equal(sends().length, 0);
  const sent = await call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  assert.equal(cards.length, 1);
  assert.match(cards[0].message, /^Withdraw 5 USDT from your OKX Funding account to your hot wallet\n/);
  assert.equal(cards[0].requestedSchema.properties.decision.title, 'Approve this exact withdrawal');
  assert.equal(journaledFirst.length, 1);
  assert.equal(journaledFirst[0].state, 'journaled');
  assert.equal(journaledFirst[0].withdrawalId, planned.withdrawalId);
  assert.equal(sends().length, 1);
  assert.equal(sends()[0].body.toAddr, HOT_WALLET);
  // A second confirm and status calls never send again, and show no card.
  assert.equal((await call('withdraw_confirm', { withdrawalId: planned.withdrawalId })).status, 'pending');
  assert.equal((await call('withdraw_status', { withdrawalId: planned.withdrawalId })).status, 'pending');
  assert.equal(sends().length, 1);
  assert.equal(cards.length, 1);
});

test('declined, closed and unanswered cards send nothing; declined is final, unanswered stays confirmable', async (t) => {
  const state = fresh();
  let reply = { action: 'decline' };
  const { call, cards, sends } = await session(t, {
    state,
    elicit: () => (typeof reply === 'function' ? reply() : reply),
  });
  const declined = await call('withdraw_prepare', { exchange: 'okx', amount: '5' });
  const no = await call('withdraw_confirm', { withdrawalId: declined.withdrawalId });
  assert.equal(no.status, 'declined', JSON.stringify(no));
  assert.equal(no.nothingWithdrawn, true);
  reply = approve();
  assert.equal((await call('withdraw_confirm', { withdrawalId: declined.withdrawalId })).status, 'declined');
  assert.equal(cards.length, 1);
  reply = { action: 'cancel' };
  const closed = await call('withdraw_prepare', { exchange: 'okx', amount: '5' });
  assert.equal((await call('withdraw_confirm', { withdrawalId: closed.withdrawalId })).status, 'declined');
  reply = () => {
    throw new Error('the client could not show the card');
  };
  const unanswered = await call('withdraw_prepare', { exchange: 'okx', amount: '5' });
  const later = await call('withdraw_confirm', { withdrawalId: unanswered.withdrawalId });
  assert.equal(later.status, 'unanswered', JSON.stringify(later));
  assert.equal(later.nothingWithdrawn, true);
  assert.equal((await call('withdraw_status', { withdrawalId: unanswered.withdrawalId })).status, 'prepared');
  assert.equal(sends().length, 0);
  reply = approve();
  assert.equal((await call('withdraw_confirm', { withdrawalId: unanswered.withdrawalId })).status, 'pending');
  assert.equal(sends().length, 1);
});

test('an expired plan opens no card and sends nothing', async (t) => {
  const state = fresh();
  let clock = Date.now();
  const { call, cards, sends } = await session(t, { state, elicit: approve, now: () => clock });
  const planned = await call('withdraw_prepare', { exchange: 'okx', amount: '5' });
  clock += 15 * 60_000 + 1;
  const expired = await call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
  assert.equal(expired.status, 'expired', JSON.stringify(expired));
  assert.equal(expired.nothingWithdrawn, true);
  assert.equal(cards.length, 0);
  assert.equal(sends().length, 0);
});

test('after the approval: the expiry first, then the fee, then the hot-wallet address; each holds and sends nothing', async (t) => {
  const state = fresh();
  const wallet = { address: HOT_WALLET };
  let clock = Date.now();
  let onCard = () => {};
  const { call, sends } = await session(t, {
    state,
    wallet,
    now: () => clock,
    elicit: () => {
      onCard();
      return approve();
    },
  });
  // The card was answered after the plan expired, and the fee and the wallet changed too: the expiry holds.
  let planned = await call('withdraw_prepare', { exchange: 'okx', amount: '5' });
  onCard = () => {
    clock += 16 * 60_000;
    state.fee = '0.9';
    wallet.address = OTHER_WALLET;
  };
  let held = await call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
  assert.equal(held.error, 'PLAN_EXPIRED', JSON.stringify(held));
  // The fee rose and the wallet changed: the fee holds first.
  state.fee = '0.8';
  wallet.address = HOT_WALLET;
  planned = await call('withdraw_prepare', { exchange: 'okx', amount: '5' });
  onCard = () => {
    state.fee = '0.9';
    wallet.address = OTHER_WALLET;
  };
  held = await call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
  assert.equal(held.error, 'WITHDRAW_FEE_CHANGED', JSON.stringify(held));
  assert.equal(held.nothingWithdrawn, true);
  // Only the wallet changed: HOT_WALLET_CHANGED.
  state.fee = '0.8';
  wallet.address = HOT_WALLET;
  planned = await call('withdraw_prepare', { exchange: 'okx', amount: '5' });
  onCard = () => {
    wallet.address = OTHER_WALLET;
  };
  held = await call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
  assert.equal(held.error, 'HOT_WALLET_CHANGED', JSON.stringify(held));
  assert.match(held.message, /Nothing was withdrawn/);
  // A held plan is final: a second confirm does not send it.
  wallet.address = HOT_WALLET;
  onCard = () => {};
  assert.equal((await call('withdraw_confirm', { withdrawalId: planned.withdrawalId })).status, 'held');
  // A lower fee is not a change that holds.
  planned = await call('withdraw_prepare', { exchange: 'okx', amount: '5' });
  onCard = () => {
    state.fee = '0.5';
  };
  assert.equal((await call('withdraw_confirm', { withdrawalId: planned.withdrawalId })).status, 'pending');
  assert.equal(sends().length, 1);
});

test('a lost answer, then an MCP restart: confirm sends nothing more, status resolves it', async (t) => {
  const state = fresh({ lose: true });
  const first = await session(t, { state, elicit: approve });
  const planned = await first.call('withdraw_prepare', { exchange: 'okx', amount: '5' });
  const unknown = await first.call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  assert.doesNotMatch(unknown.message, /[Nn]othing was withdrawn/);
  assert.equal(first.sends().length, 1);
  await first.s.close();
  state.lose = false;
  const second = await session(t, { state, elicit: approve, stateDir: first.dir });
  const again = await second.call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
  assert.equal(again.status, 'pending', JSON.stringify(again));
  assert.equal(
    (await second.call('withdraw_status', { withdrawalId: planned.withdrawalId })).status,
    'pending',
  );
  assert.equal(second.sends().length, 0);
  assert.equal(second.cards.length, 0);
  assert.equal(first.sends().length + second.sends().length, 1);
});

test('credentials missing, a client without cards, unknown ids and exchanges', async (t) => {
  const state = fresh();
  const { call } = await session(t, { state, connectKeys: false });
  const needed = await call('withdraw_prepare', { exchange: 'okx', amount: '5' });
  assert.equal(needed.error, 'CREDENTIALS_NEEDED');
  assert.deepEqual(needed.resume, { tool: 'withdraw_prepare', arguments: { exchange: 'okx', amount: '5' } });
  assert.equal((await call('withdraw_status', { withdrawalId: 'tr-1' })).error, 'WITHDRAWAL_UNKNOWN');
  assert.equal(
    (await call('withdraw_confirm', { withdrawalId: `wd-${'a'.repeat(32)}` })).error,
    'WITHDRAWAL_UNKNOWN',
  );
  assert.equal(
    (await call('withdraw_prepare', { exchange: 'kraken', amount: '5' })).error,
    'UNKNOWN_EXCHANGE',
  );
  assert.equal((await call('withdraw_prepare', { exchange: 'okx', amount: 'max' })).error, 'AMOUNT_INVALID');
  const noCards = await session(t, { state: fresh() });
  const planned = await noCards.call('withdraw_prepare', { exchange: 'okx', amount: '5' });
  const refused = await noCards.call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
  assert.equal(refused.error, 'ELICITATION_UNSUPPORTED', JSON.stringify(refused));
  assert.equal(noCards.sends().length, 0);
});

// Spec version 2, decision 8 (the owner's live check on 9c5b37f, 2026-12-12: every withdraw_status answer repeated
// the WhiteBIT acceptance text while the record's lastCheck said the history listed no such withdrawal): a pending
// answer that rests on no status read from the exchange says why, with the reason of the latest check.
test('a pending answer without an exchange status names why: not listed, a failed read; a status read shows no earlier reason', async (t) => {
  const state = fresh();
  const { call, sends } = await session(t, { state, elicit: approve });
  const planned = await call('withdraw_prepare', { exchange: 'okx', amount: '5' });
  const id = planned.withdrawalId;
  const sent = await call('withdraw_confirm', { withdrawalId: id });
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  assert.equal(sent.lastCheck, undefined);
  const accepted = sent.exchangeText;
  assert.match(accepted, /accepted/);

  // The history lists no row yet.
  const rows = state.history.splice(0);
  const notListed = await call('withdraw_status', { withdrawalId: id });
  assert.equal(notListed.status, 'pending', JSON.stringify(notListed));
  assert.equal(notListed.lastCheckResult, 'not_listed');
  assert.match(notListed.lastCheck, /lists no withdrawal with clientId/);
  assert.ok(notListed.message.includes(notListed.lastCheck), notListed.message);
  assert.match(notListed.message, /history does not list the withdrawal yet/);
  assert.doesNotMatch(notListed.message, /reports it in progress/);
  assert.notEqual(notListed.exchangeText, accepted);

  // The read fails: the failure's reason, not the earlier one.
  state.historyFails = true;
  const failed = await call('withdraw_status', { withdrawalId: id });
  assert.equal(failed.status, 'pending', JSON.stringify(failed));
  assert.equal(failed.lastCheckResult, 'read_failed');
  assert.match(failed.lastCheck, /OKX call failed/);
  assert.match(failed.message, /read failed/);
  assert.match(failed.message, /Service temporarily unavailable/);
  assert.doesNotMatch(failed.message, /lists no withdrawal/);
  assert.doesNotMatch(failed.message, /reports it in progress/);

  // A status read from the exchange: the answer as before, with no earlier reason.
  state.historyFails = false;
  state.history.push(...rows);
  const progress = await call('withdraw_status', { withdrawalId: id });
  assert.equal(progress.status, 'pending', JSON.stringify(progress));
  assert.equal(progress.exchangeStatus, '0');
  assert.equal(progress.lastCheck, undefined);
  assert.equal(progress.lastCheckResult, undefined);
  assert.match(progress.message, /reports it in progress \(0: /);
  assert.doesNotMatch(progress.message, /OKX call failed|lists no withdrawal/);

  // The exchange's success awaiting the chain (no hash): the note, as before.
  state.history[0].state = '2';
  const done = await call('withdraw_status', { withdrawalId: id });
  assert.equal(done.status, 'pending', JSON.stringify(done));
  assert.equal(done.lastCheck, undefined);
  assert.match(done.message, /reports the withdrawal of .* as done; .*no on-chain transaction hash/);
  // Then a failed read: the answer says that this check read no status.
  state.historyFails = true;
  const after = await call('withdraw_status', { withdrawalId: id });
  assert.equal(after.status, 'pending', JSON.stringify(after));
  assert.equal(after.lastCheckResult, 'read_failed');
  assert.match(after.message, /read failed/);
  assert.equal(sends().length, 1);
});

test('a pending record written by 9c5b37f with outcome.lastCheck only is intact and answered with that reason', async () => {
  const old = JSON.parse(
    fs.readFileSync(new URL('./withdrawals-9c5b37f.json', import.meta.url), 'utf8'),
  ).binance;
  const record = {
    ...old,
    state: 'pending',
    journaledAt: '2026-12-12T10:05:00.000Z',
    clientId: old.withdrawalId.slice(3),
    outcome: {
      state: 'pending',
      exchangeId: 'b1',
      exchangeText: 'Binance accepted the withdrawal (id b1)',
      checkedAt: '2026-12-12T10:20:00.000Z',
      lastCheck: `the Binance withdrawal history lists no withdrawal with withdrawOrderId ${old.withdrawalId.slice(3)} yet`,
    },
  };
  const info = inspectWithdrawal({ id: record.withdrawalId, file: 'x.json', record });
  assert.equal(info.trusted, true, JSON.stringify(info.damage));
  const answer = withdrawalAnswer(record);
  assert.equal(answer.status, 'pending');
  assert.equal(answer.lastCheck, record.outcome.lastCheck);
  assert.equal(answer.lastCheckAt, '2026-12-12T10:20:00.000Z');
  assert.ok(answer.message.includes(record.outcome.lastCheck), answer.message);
  assert.doesNotMatch(answer.message, /reports it in progress/);
});
