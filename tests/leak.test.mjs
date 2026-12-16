// Criterion 2: the hot-wallet key never leaks. With a known test key, every tool runs on success
// and error paths (spec v3: INSUFFICIENT_GAS at prepare and confirm, and the card log lines); every tool result, every MCP message in either direction, every log line
// (including the signer's stderr, relayed), everything this process writes to stdout/stderr and
// every journal file is searched for the key, with and without 0x.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { keccak256 } from 'viem';
import { CredentialSession } from '../src/credentials/session.mjs';
import { runIntake } from '../src/credentials/intake-client.mjs';
import { startSigner } from '../src/signer/client.mjs';
import { binanceDeposit } from './fakes.mjs';
import {
  body,
  connect,
  deliverSecret,
  FAKE_KEYS,
  privateDir,
  startFakeDoppler,
  TEST_KEY,
  TEST_KEY_ADDRESS,
  testToken,
} from './helpers.mjs';
import { APPROVE, world } from './world.mjs';
import { ASTER_API_TEST_KEY, ASTER_TEST_ADDRESS, ASTER_TEST_KEY, HYPERLIQUID_TEST_KEY } from './helpers.mjs';
import { circleMessage, ledgerSend, mintReceipt, walletWorld } from './wallet-world.mjs';
import { lostAnswer } from './wired-wallet.mjs';

const BARE = TEST_KEY.slice(2).toLowerCase();

function captureProcessOutput(t) {
  const captured = [];
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream);
    stream.write = (chunk, ...rest) => {
      captured.push(String(chunk));
      return original(chunk, ...rest);
    };
    t.after(() => {
      stream.write = original;
    });
  }
  return captured;
}

function filesUnder(dir) {
  return fs.readdirSync(dir, { recursive: true }).map((name) => path.join(dir, String(name)));
}

function assertClean(texts, where) {
  for (const text of texts) {
    const lower = String(text).toLowerCase();
    assert.ok(!lower.includes(BARE), `${where} contains the key: ${String(text).slice(0, 200)}`);
  }
}

test('the hot-wallet key never appears in any tool result, MCP message, log line, output or journal', async (t) => {
  const output = captureProcessOutput(t);
  const w = await world(t, { rpcProxy: true });
  const results = [];
  const call = async (session, name, args) => {
    const result = await session.call(name, args);
    results.push(JSON.stringify(result));
    return body(result);
  };

  // Credentials: error paths before any session, then a manual card fed the hot-wallet key itself.
  const session = await w.open({ withDoppler: false });
  await call(session, 'fundkit_credentials', { provider: 'doppler', exchanges: ['kraken'] });
  await call(session, 'fundkit_secret_submit', { stepId: 'st-0', file: '/nonexistent' });
  await call(session, 'fundkit_secret_cancel', { stepId: 'st-0' });
  await call(session, 'topup_prepare', { exchange: 'binance', amount: '2' });
  // Follow-ups, decision 6: manual entry without a Doppler session opens the token card first; the
  // key fed to it, bare and wrapped (review round 4, I4), is refused as not a token.
  const manual = await call(session, 'fundkit_credentials', { provider: 'manual', exchanges: ['binance'] });
  let step = manual.secretStep;
  assert.equal(step.request.label, 'Doppler Service Token');
  for (const value of [TEST_KEY, BARE, `"${TEST_KEY}",`, `HOT_WALLET_PRIVATE_KEY=${TEST_KEY}`]) {
    const refused = await call(session, 'fundkit_secret_submit', {
      stepId: step.stepId,
      file: deliverSecret(privateDir(), value),
    });
    assert.equal(refused.error, 'TOKEN_FORMAT');
    step = (await call(session, 'fundkit_credentials', { provider: 'manual', exchanges: ['binance'] }))
      .secretStep;
  }
  await call(session, 'fundkit_secret_cancel', { stepId: step.stepId });

  // A token card answered with the key instead of a token.
  const tokenCard = await call(session, 'fundkit_credentials', {
    provider: 'doppler',
    exchanges: ['binance'],
  });
  const wrongToken = await call(session, 'fundkit_secret_submit', {
    stepId: tokenCard.secretStep.stepId,
    file: deliverSecret(privateDir(), TEST_KEY),
  });
  assert.equal(wrongToken.error, 'TOKEN_FORMAT');

  // The real Doppler path with a malformed key that contains the key's hex: the signer refuses it.
  w.doppler.secrets.HOT_WALLET_PRIVATE_KEY = `${TEST_KEY}ff`;
  const badKeyCard = await call(session, 'fundkit_credentials', {
    provider: 'doppler',
    exchanges: ['binance'],
  });
  const badKey = await call(session, 'fundkit_secret_submit', {
    stepId: badKeyCard.secretStep.stepId,
    file: deliverSecret(privateDir(), w.token),
  });
  assert.equal(badKey.error, 'KEY_MALFORMED');
  w.doppler.secrets.HOT_WALLET_PRIVATE_KEY = TEST_KEY;

  // Spec v5: HOT_WALLET_EVM_ADDRESS that is not the key's address (here it holds the key itself): the
  // signer starts, signs nothing, and its WALLET_ADDRESS_MISMATCH answer never repeats the value.
  w.doppler.secrets.HOT_WALLET_EVM_ADDRESS = TEST_KEY;
  const okCard = await call(session, 'fundkit_credentials', {
    provider: 'doppler',
    exchanges: ['binance', 'bybit'],
  });
  const ready = await call(session, 'fundkit_secret_submit', {
    stepId: okCard.secretStep.stepId,
    file: deliverSecret(privateDir(), w.token),
  });
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  const mismatchPlan = await call(session, 'topup_prepare', { exchange: 'binance', amount: '1' });
  assert.equal(
    (await call(session, 'topup_confirm', { planId: mismatchPlan.plan.planId })).error,
    'WALLET_ADDRESS_MISMATCH',
  );
  // A different address: the same refusal, naming both addresses.
  w.doppler.secrets.HOT_WALLET_EVM_ADDRESS = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
  await session.app.credentials.signer().close();
  assert.equal(
    (await call(session, 'topup_confirm', { planId: mismatchPlan.plan.planId })).error,
    'WALLET_ADDRESS_MISMATCH',
  );
  // Present but empty (repair round 12, item 4): the same refusal, over MCP.
  w.doppler.secrets.HOT_WALLET_EVM_ADDRESS = '';
  await session.app.credentials.signer().close();
  assert.equal(
    (await call(session, 'topup_confirm', { planId: mismatchPlan.plan.planId })).error,
    'WALLET_ADDRESS_MISMATCH',
  );
  // Absent again: the restarted signer signs as before.
  delete w.doppler.secrets.HOT_WALLET_EVM_ADDRESS;
  await session.app.credentials.signer().close();

  // Success paths with the good key, then error paths of the top-up tools.
  const planned = await call(session, 'topup_prepare', { exchange: 'binance', amount: '2' });
  assert.equal(planned.status, 'planned');
  const sent = await call(session, 'topup_confirm', { planId: planned.plan.planId });
  assert.equal(sent.status, 'sent');
  await call(session, 'topup_confirm', { planId: planned.plan.planId });
  await call(session, 'topup_status', { planId: planned.plan.planId });
  // Status through an RPC node that lacks the receipt: unknown, then the exchange's record.
  w.proxy.fault = 'noReceipt';
  assert.equal((await call(session, 'topup_status', { planId: planned.plan.planId })).status, 'unknown');
  w.clients.binance.state.deposits = [binanceDeposit({ txId: sent.txHash, status: 1, amount: '2' })];
  assert.equal((await call(session, 'topup_status', { planId: planned.plan.planId })).status, 'credited');
  // A receipt without its status field (review round 3, D2).
  w.clients.binance.state.deposits = [];
  w.proxy.fault = 'receiptStatus';
  assert.equal((await call(session, 'topup_status', { planId: planned.plan.planId })).status, 'unknown');
  // Review round 5, R2-2: an empty broadcast acknowledgement is unknown, with the node's answer.
  w.proxy.fault = 'ack';
  w.proxy.ack = () => null;
  const ackPlan = await call(session, 'topup_prepare', { exchange: 'binance', amount: '1' });
  assert.equal((await call(session, 'topup_confirm', { planId: ackPlan.plan.planId })).status, 'unknown');
  w.proxy.fault = null;

  for (const args of [
    { exchange: 'binance', amount: '0.1234567', network: 'arbitrum' },
    { exchange: 'binance', amount: '1000' },
    { exchange: 'kraken', amount: '2' },
    { exchange: 'bybit', amount: '2', network: 'tron' },
  ]) {
    assert.ok((await call(session, 'topup_prepare', args)).error);
  }
  w.answers.elicit = () => ({ action: 'decline' });
  const declinedPlan = await call(session, 'topup_prepare', { exchange: 'bybit', amount: '1' });
  assert.equal(
    (await call(session, 'topup_confirm', { planId: declinedPlan.plan.planId })).error,
    'CARD_DECLINED',
  );
  await call(session, 'topup_status', { planId: declinedPlan.plan.planId });
  await call(session, 'topup_confirm', { planId: 'tp-nope' });
  await call(session, 'topup_status', { planId: 'tp-nope' });

  // A card that gets no answer (the client fails the request): CARD_NO_ANSWER.
  w.answers.elicit = () => {
    throw new Error('the host lost the card');
  };
  const silentPlan = await call(session, 'topup_prepare', { exchange: 'bybit', amount: '1' });
  assert.equal(
    (await call(session, 'topup_confirm', { planId: silentPlan.plan.planId })).error,
    'CARD_NO_ANSWER',
  );

  // A changed address; then spec v3's INSUFFICIENT_GAS at prepare and at confirm; then a gas
  // failure at the broadcast (the native coin withdrawn as the broadcast reaches the node, which
  // refuses it -> unknown with the hash) and its status; the next plan on that wallet and chain
  // holds, naming it.
  w.answers.elicit = APPROVE;
  const movedPlan = await call(session, 'topup_prepare', { exchange: 'bybit', amount: '1' });
  w.clients.bybit.state.address = '0x00000000000000000000000000000000000000cc';
  assert.equal(
    (await call(session, 'topup_confirm', { planId: movedPlan.plan.planId })).error,
    'ADDRESS_CHANGED',
  );
  const bscClient = w.chains.bsc.anvil.client;
  const nativeBalance = await bscClient.getBalance({ address: planned.plan.hotWallet });
  const drain = () => bscClient.setBalance({ address: planned.plan.hotWallet, value: 0n });
  const refill = () => bscClient.setBalance({ address: planned.plan.hotWallet, value: nativeBalance });
  await drain();
  assert.equal(
    (await call(session, 'topup_prepare', { exchange: 'binance', amount: '1' })).error,
    'INSUFFICIENT_GAS',
  );
  await refill();
  const gasPlan = await call(session, 'topup_prepare', { exchange: 'binance', amount: '1' });
  await drain();
  assert.equal(
    (await call(session, 'topup_confirm', { planId: gasPlan.plan.planId })).error,
    'INSUFFICIENT_GAS',
  );
  await refill();
  w.proxy.onRequest = async (data) => {
    if (data.includes('eth_sendRawTransaction')) await drain();
  };
  assert.equal((await call(session, 'topup_confirm', { planId: gasPlan.plan.planId })).status, 'unknown');
  w.proxy.onRequest = null;
  await refill();
  assert.equal((await call(session, 'topup_status', { planId: gasPlan.plan.planId })).status, 'unknown');
  const heldPlan = await call(session, 'topup_prepare', { exchange: 'binance', amount: '1' });
  assert.equal(
    (await call(session, 'topup_confirm', { planId: heldPlan.plan.planId })).error,
    'EARLIER_TRANSFER_UNRESOLVED',
  );
  await call(session, 'topup_status', { planId: heldPlan.plan.planId });

  // Review round 4, I2: the plan expires during the address re-read after approval (on Arbitrum: BSC
  // is held by the gas plan above); nothing is signed.
  const latePlan = await call(session, 'topup_prepare', {
    exchange: 'binance',
    amount: '1',
    network: 'arbitrum',
  });
  const binanceClient = w.clients.binance;
  const readAddress = binanceClient.fetchDepositAddress;
  w.answers.elicit = () => {
    binanceClient.fetchDepositAddress = async (...args) => {
      w.clock.offsetMs = 16 * 60_000;
      return readAddress.apply(binanceClient, args);
    };
    return APPROVE();
  };
  assert.equal(
    (await call(session, 'topup_confirm', { planId: latePlan.plan.planId })).error,
    'PLAN_EXPIRED',
  );
  binanceClient.fetchDepositAddress = readAddress;
  w.clock.offsetMs = 0;
  w.answers.elicit = APPROVE;

  // Review round 4, I3: status with the exchange, then the RPC node, unreadable.
  binanceClient.state.error = { message: 'binance is down' };
  assert.ok((await call(session, 'topup_status', { planId: gasPlan.plan.planId })).unavailable);
  delete binanceClient.state.error;
  w.proxy.fault = 'down';
  assert.ok((await call(session, 'topup_status', { planId: gasPlan.plan.planId })).unavailable);
  w.proxy.fault = null;

  // A damaged journal record that holds a transaction (review round 3, D4).
  const planFile = path.join(w.stateDir, 'plans', `${planned.plan.planId}.json`);
  const damaged = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  damaged.plan.hotWalletBalance = '1000000';
  fs.writeFileSync(planFile, JSON.stringify(damaged));
  assert.equal((await call(session, 'topup_confirm', { planId: planned.plan.planId })).error, 'PLAN_CORRUPT');
  assert.equal((await call(session, 'topup_status', { planId: planned.plan.planId })).error, 'PLAN_CORRUPT');
  // A truncated record (review round 4, I1), and the hold it causes on a new plan.
  fs.writeFileSync(planFile, `${JSON.stringify(damaged, null, 2)}`.slice(0, 900));
  assert.equal((await call(session, 'topup_status', { planId: planned.plan.planId })).error, 'PLAN_CORRUPT');
  assert.equal((await call(session, 'topup_confirm', { planId: planned.plan.planId })).error, 'PLAN_CORRUPT');
  const arbitrumPlan = await call(session, 'topup_prepare', {
    exchange: 'bybit',
    amount: '1',
    network: 'arbitrum',
  });
  // Spec v5, decision 13: the damaged record blocks only its own plan; another plan is sent, and
  // the result carries the journal warning naming the damaged record.
  const arbitrumSent = await call(session, 'topup_confirm', { planId: arbitrumPlan.plan.planId });
  assert.equal(arbitrumSent.status, 'sent');
  assert.ok(arbitrumSent.journalWarning.damagedRecords.some((entry) => entry.planId === planned.plan.planId));
  // A changed digit in the signed transaction: what it decodes to is shown only as unverified.
  const raw = `${damaged.tx.raw.slice(0, -3)}${damaged.tx.raw.at(-3) === 'f' ? 'e' : 'f'}${damaged.tx.raw.slice(-2)}`;
  fs.writeFileSync(
    planFile,
    JSON.stringify({ ...damaged, tx: { ...damaged.tx, raw, hash: keccak256(raw) } }),
  );
  assert.ok((await call(session, 'topup_status', { planId: planned.plan.planId })).unverified);

  // A fresh session without exchange credentials asks for them with the chain's view (D3).
  const fresh = await w.open({ withDoppler: false });
  assert.equal(
    (await call(fresh, 'topup_status', { planId: gasPlan.plan.planId })).error,
    'CREDENTIALS_NEEDED',
  );
  await fresh.close();
  assertClean(fresh.messages, 'an MCP message of the fresh session');

  // The signer stops: the next call restarts it (or holds) without leaking anything.
  await session.app.credentials.signer().close();
  await call(session, 'topup_prepare', { exchange: 'bybit', amount: '1' });

  await session.close();

  assert.ok(results.length >= 30, `ran ${results.length} tool calls`);
  assertClean(results, 'a tool result');
  assertClean(session.messages, 'an MCP message');
  assertClean(w.logs, 'a log line');
  assert.ok(
    w.logs.some((line) => line.includes('signer')),
    'signer lines are relayed to the log',
  );
  // Spec v3, D-C2: the card lines (sent, and every kind of end the run reached) are in the sweep.
  for (const card of [
    /card for plan tp-\w+ sent at /,
    /: wait ended at .*: approved/,
    /: wait ended at .*: declined/,
  ]) {
    assert.ok(
      w.logs.some((line) => card.test(line)),
      `a card log line ${card}`,
    );
  }
  assert.ok(
    w.logs.some((line) => /: wait ended at .*: no answer/.test(line)),
    'a no-answer card line',
  );
  assertClean(output, 'process output');
  const journalFiles = filesUnder(w.stateDir).filter((file) => fs.statSync(file).isFile());
  assert.ok(journalFiles.length > 0);
  assertClean(
    journalFiles.map((file) => fs.readFileSync(file, 'utf8')),
    'a journal file',
  );
});

/** No 8-character window of the key's hex (any case) and no 4 raw key bytes in `chunks`. */
function assertNoKeyMaterial(chunks, where) {
  const all = Buffer.concat(
    chunks.map((chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))),
  );
  const text = all.toString('latin1').toLowerCase();
  for (let i = 0; i + 8 <= BARE.length; i += 1) {
    assert.ok(!text.includes(BARE.slice(i, i + 8)), `a fragment of the wallet key in ${where}`);
  }
  const keyBytes = Buffer.from(BARE, 'hex');
  for (let i = 0; i + 4 <= keyBytes.length; i += 1) {
    assert.equal(all.indexOf(keyBytes.subarray(i, i + 4)), -1, `raw key bytes in ${where}`);
  }
}

// Follow-ups, decisions 5, 6 and 18: a Doppler value that holds the hot-wallet key but is refused
// by the format check (not one word) never reaches the MCP process, a result, a log line, an error or
// an MCP message, on connect (the request's own exchange: the refusal is the answer), on a partial
// connect (the other exchange's keys are kept) and on a later read. Manual entry without a Doppler
// session opens the token card first. fundkit no longer looks for wallet secrets: the key entered
// as an exchange value is accepted and still never appears in any of them. The intake gets no
// wallet address.
test('a refused Doppler value holding the key, a partial connect and manual entry after the token never leak the key', async (t) => {
  const output = captureProcessOutput(t);
  const token = testToken();
  const refusedValue = `gate ${BARE}`;
  const doppler = await startFakeDoppler({
    token,
    secrets: { ...FAKE_KEYS, HOT_WALLET_PRIVATE_KEY: TEST_KEY, GATE_SECRET: refusedValue },
  });
  t.after(() => doppler.close());
  const env = { PATH: process.env.PATH, FUNDKIT_DOPPLER_API: doppler.url };

  // Over MCP, with the real signer process.
  const logs = [];
  const results = [];
  const sessions = [];
  const open = async () => {
    const session = await connect({ env, write: (line) => logs.push(line) });
    t.after(() => session.close());
    sessions.push(session);
    return session;
  };
  const call = async (session, name, args) => {
    const result = await session.call(name, args);
    results.push(JSON.stringify(result));
    return body(result);
  };
  const submit = (session, stepId, value) =>
    call(session, 'fundkit_secret_submit', { stepId, file: deliverSecret(privateDir(), value) });
  const connectDoppler = async (session, exchanges) => {
    const card = await call(session, 'fundkit_credentials', { provider: 'doppler', exchanges });
    return submit(session, card.secretStep.stepId, token);
  };
  // Decision 5: the request's own exchange refused is the answer; a later read refuses it again.
  const first = await open();
  const own = await connectDoppler(first, ['gate']);
  assert.equal(own.error, 'DOPPLER_VALUE_REFUSED', JSON.stringify(own));
  assert.equal(
    (await call(first, 'topup_prepare', { exchange: 'gate', amount: '1' })).error,
    'DOPPLER_VALUE_REFUSED',
  );
  // A partial connect: Binance kept, Gate named.
  const second = await open();
  const partial = await connectDoppler(second, ['binance', 'gate']);
  assert.equal(partial.status, 'ready', JSON.stringify(partial));
  assert.equal(partial.hotWallet, TEST_KEY_ADDRESS);
  assert.deepEqual(
    partial.refused.map((entry) => [entry.exchange, entry.error]),
    [['gate', 'DOPPLER_VALUE_REFUSED']],
  );
  assert.equal((await second.app.credentials.keysFor('binance')).apiKey, FAKE_KEYS.BINANCE_APIKEY);
  // Decision 6 and 18: manual entry opens the token card first; the key as a Bitget API key and
  // secret is accepted now, and still never echoed.
  const third = await open();
  let reply = await call(third, 'fundkit_credentials', { provider: 'manual', exchanges: ['bitget'] });
  assert.equal(reply.secretStep.request.label, 'Doppler Service Token');
  reply = await submit(third, reply.secretStep.stepId, token);
  assert.equal(reply.secretStep.request.label, 'Bitget API key', JSON.stringify(reply));
  for (const value of [BARE, BARE.toUpperCase(), FAKE_KEYS.BITGET_PASSWORD]) {
    reply = await submit(third, reply.secretStep.stepId, value);
  }
  assert.equal(reply.status, 'ready', JSON.stringify(reply));
  assertNoKeyMaterial(first.app.credentials.values(), 'the session of a refused connect');
  assertNoKeyMaterial(second.app.credentials.values(), 'the session of a partial connect');
  for (const session of sessions) await session.close();
  assertNoKeyMaterial(results, 'a tool result');
  assertNoKeyMaterial(
    sessions.flatMap((session) => session.messages),
    'an MCP message',
  );
  assertNoKeyMaterial(logs, 'a log line');
  assertNoKeyMaterial(output, 'process output');

  // The intake boundary: what the MCP process sends to the intake and receives from it.
  const requests = [];
  const received = [];
  const signerLogs = [];
  const intake = (request) => {
    requests.push(structuredClone(request));
    return runIntake(request, { onData: (chunk) => received.push(Buffer.from(chunk)) });
  };
  const credentials = new CredentialSession({
    env,
    startSigner: (given) => startSigner(given, { env, log: (line) => signerLogs.push(line) }),
    log: (line) => signerLogs.push(line),
    intake,
    dopplerIntake: intake,
  });
  t.after(() => credentials.close());
  const viaCard = async (start, value) => {
    const started = await start;
    return credentials.submit({
      stepId: (started.secretStep ?? started.retry).stepId,
      file: deliverSecret(privateDir(), value),
    });
  };
  const connected = await viaCard(
    credentials.start({ provider: 'doppler', exchanges: ['binance', 'gate'] }),
    token,
  );
  assert.equal(connected.status, 'ready', JSON.stringify(connected));
  assert.equal(await credentials.keysFor('gate'), null, 'GATE_SECRET refused on a later read too');
  const manual = await credentials.start({ provider: 'manual', exchanges: ['mexc'] });
  const refusedCard = await viaCard(manual, `key ${TEST_KEY}`);
  assert.equal(refusedCard.error, 'VALUE_REFUSED');
  credentials.cancel({ stepId: refusedCard.retry.stepId });
  await credentials.close();

  const tokenCards = requests.filter((request) => request.card === 'token');
  const fieldCards = requests.filter((request) => request.card === 'field');
  const dopplerReads = requests.filter((request) => request.kind === 'doppler');
  assert.equal(tokenCards.length, 1);
  assert.equal(fieldCards.length, 1);
  assert.equal(dopplerReads.length, 2);
  for (const request of [...tokenCards, ...fieldCards]) {
    assert.deepEqual(Object.keys(request).sort(), ['card', 'discard', 'field', 'file', 'notBefore']);
  }
  for (const request of dopplerReads) {
    assert.deepEqual(Object.keys(request).sort(), ['api', 'kind', 'names', 'token']);
    assert.ok(
      request.names.every((name) => !name.startsWith('WALLET_')),
      'the intake never reads a wallet secret',
    );
  }
  assertNoKeyMaterial([JSON.stringify(requests)], 'a request to the intake');
  assertNoKeyMaterial(received, 'what the intake sent back');
  assertNoKeyMaterial([JSON.stringify([connected, refusedCard])], 'an answer');
  assertNoKeyMaterial([credentials.lastProblem ?? ''], 'an error');
  assertNoKeyMaterial(signerLogs, 'a log line');
  assertNoKeyMaterial(output, 'process output');
});

// Phase B, criterion 4: the three transfer tools and the automatic transfer after a credited top-up, on
// success and error paths (including exchange answers that quote a passphrase or a secret), never put the
// hot-wallet key, an API key, an API secret or a passphrase into a result, an MCP message, a log line, the
// process output or a journal file.
test('Phase B: exchange_balances, exchange_transfer, exchange_transfer_status and the automatic transfer never leak a secret', async (t) => {
  const { okxRoutes, okxDeposit, kucoinRoutes } = await import('./exchange-fakes.mjs');
  const { wiredVenue } = await import('./wired.mjs');
  const output = captureProcessOutput(t);
  const SECRETS = [TEST_KEY, BARE, ...Object.values(FAKE_KEYS)];
  const state = { kucoinMode: 'UNIFIED', kucoinTo: 'FUNDING' };
  const okx = await wiredVenue('okx', okxRoutes(state), { password: FAKE_KEYS.OKX_PASSWORD });
  const kucoin = await wiredVenue('kucoin', kucoinRoutes(state), { password: FAKE_KEYS.KUCOIN_PASSWORD });
  const echo = (text) => ({ status: 400, text: JSON.stringify({ code: '40099', msg: text }) });
  const bitget = await wiredVenue(
    'bitget',
    {
      'GET /api/v3/account/settings': echo(
        `bad passphrase ${FAKE_KEYS.BITGET_PASSWORD} for ${FAKE_KEYS.BITGET_APIKEY}`,
      ),
    },
    { password: FAKE_KEYS.BITGET_PASSWORD },
  );
  for (const venue of [okx, kucoin, bitget]) venue.client.enableRateLimit = false;
  const w = await world(t, {
    exchangeClients: { okx: okx.client, kucoin: kucoin.client, bitget: bitget.client },
  });
  const results = [];
  const session = await w.open();
  const call = async (name, args) => {
    const result = await session.call(name, args);
    results.push(JSON.stringify(result));
    return body(result);
  };

  // The three tools, success paths.
  for (const exchange of ['okx', 'kucoin', 'bitget']) await call('exchange_balances', { exchange });
  const done = await call('exchange_transfer', { exchange: 'okx', direction: 'to_trading', amount: '1' });
  assert.equal(done.status, 'done', JSON.stringify(done));
  await call('exchange_transfer_status', { transferId: done.transferId });
  const uta = await call('exchange_transfer', { exchange: 'kucoin', direction: 'to_trading', amount: 'max' });
  assert.equal(uta.status, 'done', JSON.stringify(uta));
  // Error paths: an exchange answer quoting the passphrase and the secret, a lost answer, a mode read that
  // echoes the passphrase.
  const okxTransfer = okxRoutes(state)['POST /api/v5/asset/transfer'];
  okx.client.fetchImplementation = ((original) => async (url, options) => {
    if (new URL(url).pathname === '/api/v5/asset/transfer') {
      return new Response(
        JSON.stringify({
          code: '50113',
          msg: `Invalid signature ${FAKE_KEYS.OKX_SECRET} ${FAKE_KEYS.OKX_PASSWORD}`,
          data: [],
        }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
    }
    return original(url, options);
  })(okx.client.fetchImplementation);
  const echoed = await call('exchange_transfer', { exchange: 'okx', direction: 'to_trading', amount: '1' });
  assert.equal(echoed.status, 'unknown', JSON.stringify(echoed));
  await call('exchange_transfer_status', { transferId: echoed.transferId });
  const held = await call('exchange_transfer', { exchange: 'bitget', direction: 'to_trading', amount: '1' });
  assert.equal(held.error, 'ACCOUNT_MODE_UNKNOWN', JSON.stringify(held));
  await call('exchange_balances', { exchange: 'bitget' });
  assert.ok(okxTransfer);

  // The automatic transfer after a credited top-up (OKX: arbitrum).
  okx.client.fetchImplementation = (
    await wiredVenue('okx', okxRoutes(state), { password: FAKE_KEYS.OKX_PASSWORD })
  ).client.fetchImplementation;
  const planned = await call('topup_prepare', { exchange: 'okx', amount: '2', thenToTrading: true });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  const sent = await call('topup_confirm', { planId: planned.plan.planId });
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  state.okxDeposits.push(okxDeposit(sent.txHash));
  const credited = await call('topup_status', { planId: planned.plan.planId });
  assert.equal(credited.then.status, 'done', JSON.stringify(credited.then));
  await call('topup_status', { planId: planned.plan.planId });

  const sweep = (texts, where) => {
    for (const text of texts) {
      const value = String(text);
      for (const secret of SECRETS) {
        assert.ok(!value.includes(secret), `${where} contains a secret: ${value.slice(0, 160)}`);
        assert.ok(!value.includes(encodeURIComponent(secret)), `${where} contains a secret (URL-encoded)`);
      }
      assert.ok(!value.toLowerCase().includes(BARE), `${where} contains the hot-wallet key`);
    }
  };
  sweep(results, 'a tool result');
  sweep(session.messages, 'an MCP message');
  sweep(w.logs, 'a log line');
  sweep(output, 'process output');
  for (const file of filesUnder(w.stateDir)) {
    if (fs.statSync(file).isFile()) sweep([fs.readFileSync(file, 'utf8')], `journal file ${file}`);
  }
  assert.ok(results.length >= 12);
  assert.ok(fs.readdirSync(path.join(w.stateDir, 'transfers')).length >= 4);
});

// Automatic transfer spec (KuCoin spot, Binance unlock), decisions 2 and 3: exchange_balances with the KuCoin Spot
// account, exchange_transfer with from "spot" (done, held on another exchange or direction, and a KuCoin error that
// quotes the passphrase and the secret), exchange_transfer_status, and the automatic transfer from TRADE.
test('KuCoin spot: from "spot", the Spot balance and the automatic transfer from TRADE never leak a secret', async (t) => {
  const { kucoinRoutes, kucoinDeposit, okxRoutes } = await import('./exchange-fakes.mjs');
  const { wiredVenue } = await import('./wired.mjs');
  const output = captureProcessOutput(t);
  const SECRETS = [TEST_KEY, BARE, ...Object.values(FAKE_KEYS)];
  const state = { kucoinTo: 'TRADE', kucoinTradeAvailable: '482.06' };
  const routes = kucoinRoutes(state);
  const kucoin = await wiredVenue('kucoin', routes, { password: FAKE_KEYS.KUCOIN_PASSWORD });
  const okx = await wiredVenue('okx', okxRoutes(state), { password: FAKE_KEYS.OKX_PASSWORD });
  for (const venue of [kucoin, okx]) venue.client.enableRateLimit = false;
  const w = await world(t, { balance: '20', exchangeClients: { kucoin: kucoin.client, okx: okx.client } });
  const results = [];
  const session = await w.open();
  const call = async (name, args) => {
    const result = await session.call(name, args);
    results.push(JSON.stringify(result));
    return body(result);
  };

  const balances = await call('exchange_balances', { exchange: 'kucoin' });
  assert.equal(balances.spot.availableUSDT, '482.06', JSON.stringify(balances));
  const spot = { exchange: 'kucoin', direction: 'to_trading', amount: '2', from: 'spot' };
  const done = await call('exchange_transfer', spot);
  assert.equal(done.status, 'done', JSON.stringify(done));
  await call('exchange_transfer_status', { transferId: done.transferId });
  assert.equal(
    (await call('exchange_transfer', { ...spot, exchange: 'okx' })).error,
    'TRANSFER_SOURCE_UNSUPPORTED',
  );
  assert.equal(
    (await call('exchange_transfer', { ...spot, direction: 'to_deposit' })).error,
    'TRANSFER_SOURCE_UNSUPPORTED',
  );
  // KuCoin answers the transfer with an undocumented code whose msg quotes the passphrase and the secret.
  const send = routes['POST /api/v3/accounts/universal-transfer'];
  routes['POST /api/v3/accounts/universal-transfer'] = () => ({
    status: 400,
    text: JSON.stringify({
      code: '400100',
      msg: `bad passphrase ${FAKE_KEYS.KUCOIN_PASSWORD} for ${FAKE_KEYS.KUCOIN_SECRET}`,
    }),
  });
  const echoed = await call('exchange_transfer', { ...spot, amount: '3' });
  assert.equal(echoed.status, 'unknown', JSON.stringify(echoed));
  await call('exchange_transfer_status', { transferId: echoed.transferId });
  routes['POST /api/v3/accounts/universal-transfer'] = send;

  // The automatic transfer of a default plan whose address credits TRADE.
  const planned = await call('topup_prepare', { exchange: 'kucoin', amount: '2' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  const sent = await call('topup_confirm', { planId: planned.plan.planId });
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  state.kucoinDeposits.push(kucoinDeposit(sent.txHash, { amount: '2' }));
  const credited = await call('topup_status', { planId: planned.plan.planId });
  assert.equal(credited.then.status, 'done', JSON.stringify(credited.then));
  assert.equal(credited.then.from, 'TRADE');
  await call('topup_status', { planId: planned.plan.planId });

  const sweep = (texts, where) => {
    for (const text of texts) {
      const value = String(text);
      for (const secret of SECRETS) {
        assert.ok(!value.includes(secret), `${where} contains a secret: ${value.slice(0, 160)}`);
        assert.ok(!value.includes(encodeURIComponent(secret)), `${where} contains a secret (URL-encoded)`);
      }
      assert.ok(!value.toLowerCase().includes(BARE), `${where} contains the hot-wallet key`);
    }
  };
  sweep(results, 'a tool result');
  sweep(session.messages, 'an MCP message');
  sweep(w.logs, 'a log line');
  sweep(output, 'process output');
  for (const file of filesUnder(w.stateDir)) {
    if (fs.statSync(file).isFile()) sweep([fs.readFileSync(file, 'utf8')], `journal file ${file}`);
  }
  assert.ok(fs.readdirSync(path.join(w.stateDir, 'transfers')).length >= 3);
});

// Automatic transfer spec, decision 4: a Binance deposit at status 6 (the transfer waits), then an undocumented
// transfer code whose msg quotes the API key and the secret: the quoted msg is redacted in the result and the
// transfers/ record, and no secret reaches an MCP message, a log line or the output.
test('Binance unlock: the wait and an undocumented code whose msg quotes the key and the secret never leak them', async (t) => {
  const output = captureProcessOutput(t);
  const SECRETS = [TEST_KEY, BARE, FAKE_KEYS.BINANCE_APIKEY, FAKE_KEYS.BINANCE_SECRET];
  const w = await world(t, { balance: '20' });
  const binance = w.clients.binance;
  const results = [];
  const session = await w.open();
  const call = async (name, args) => {
    const result = await session.call(name, args);
    results.push(JSON.stringify(result));
    return body(result);
  };
  const planned = await call('topup_prepare', { exchange: 'binance', amount: '2' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  const sent = await call('topup_confirm', { planId: planned.plan.planId });
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  binance.state.deposits = [binanceDeposit({ txId: sent.txHash, status: 6, amount: '2' })];
  const locked = await call('topup_status', { planId: planned.plan.planId });
  assert.equal(locked.then.status, 'waitingUnlock', JSON.stringify(locked));
  binance.state.transferError = {
    message: `binance ${JSON.stringify({
      code: 331020,
      msg: `key ${FAKE_KEYS.BINANCE_APIKEY} secret ${FAKE_KEYS.BINANCE_SECRET} not allowed`,
    })}`,
  };
  binance.state.deposits = [binanceDeposit({ txId: sent.txHash, status: 1, amount: '2' })];
  const unknown = await call('topup_status', { planId: planned.plan.planId });
  assert.equal(unknown.then.status, 'unknown', JSON.stringify(unknown.then));
  assert.match(
    unknown.then.exchangeText,
    /^Binance answered the undocumented code 331020: "key \[redacted\] secret \[redacted\] not allowed"$/,
  );
  const status = await call('exchange_transfer_status', { transferId: unknown.then.transferId });
  assert.equal(status.status, 'unknown', JSON.stringify(status));
  await call('topup_status', { planId: planned.plan.planId });

  const sweep = (texts, where) => {
    for (const text of texts) {
      const value = String(text);
      for (const secret of SECRETS) {
        assert.ok(!value.includes(secret), `${where} contains a secret: ${value.slice(0, 160)}`);
        assert.ok(!value.includes(encodeURIComponent(secret)), `${where} contains a secret (URL-encoded)`);
      }
    }
  };
  sweep(results, 'a tool result');
  sweep(session.messages, 'an MCP message');
  sweep(w.logs, 'a log line');
  sweep(output, 'process output');
  const records = filesUnder(path.join(w.stateDir, 'transfers')).filter((file) => file.endsWith('.json'));
  assert.equal(records.length, 1);
  assert.match(fs.readFileSync(records[0], 'utf8'), /331020/);
  for (const file of filesUnder(w.stateDir)) {
    if (fs.statSync(file).isFile()) sweep([fs.readFileSync(file, 'utf8')], `journal file ${file}`);
  }
});

// Phase B follow-ups, decision 1: Gate answers HTTP 401 INVALID_KEY with a message that quotes the API key
// and the secret (Gate has no passphrase) to the transfer lookup by tx_id (GET /wallet/transfers?tx_id=) and
// to the futures account-book read. Gate's label and message reach no result of exchange_transfer or
// exchange_transfer_status, no MCP message, no transfers/ record and no log line.
test('Phase B follow-ups: a Gate error quoting the key and the secret, from the tx_id lookup and the account book, never leaks', async (t) => {
  const { wiredVenue } = await import('./wired.mjs');
  const output = captureProcessOutput(t);
  const SECRETS = [TEST_KEY, BARE, ...Object.values(FAKE_KEYS)];
  const INVALID_KEY = {
    status: 401,
    text: JSON.stringify({
      label: 'INVALID_KEY',
      message: `Invalid key provided: ${FAKE_KEYS.GATE_APIKEY} signed with ${FAKE_KEYS.GATE_SECRET}`,
    }),
  };
  const routes = {
    'GET /api/v4/unified/unified_mode': { mode: 'classic', settings: {} },
    'GET /api/v4/spot/accounts': [{ currency: 'USDT', available: '20.5', locked: '0', update_id: 1 }],
    'GET /api/v4/futures/usdt/accounts': { total: '9', available: '8.75', currency: 'USDT', bonus: '0' },
    'POST /api/v4/wallet/transfers': (request) => ({ tx_id: 59636381286 + request.body.amount.length }),
    'GET /api/v4/wallet/transfers': INVALID_KEY,
    'GET /api/v4/futures/usdt/account_book': INVALID_KEY,
  };
  const gate = await wiredVenue('gate', routes);
  gate.client.enableRateLimit = false;
  const w = await world(t, { exchangeClients: { gate: gate.client } });
  const results = [];
  const session = await w.open();
  const call = async (name, args) => {
    const result = await session.call(name, args);
    results.push(JSON.stringify(result));
    return body(result);
  };
  const lookups = () => gate.requests.filter((request) => request.path === '/api/v4/wallet/transfers');
  const bookReads = () =>
    gate.requests.filter((request) => request.path === '/api/v4/futures/usdt/account_book');

  // Both reads answer 401: the transfer's status after Gate accepted it, and its status call.
  const both = await call('exchange_transfer', { exchange: 'gate', direction: 'to_trading', amount: '1' });
  assert.equal(both.status, 'unknown', JSON.stringify(both));
  assert.equal(both.exchangeId, '59636381287');
  assert.match(both.exchangeText, /INVALID_KEY/);
  await call('exchange_transfer_status', { transferId: both.transferId });
  // Only the lookup by tx_id answers 401; the account book lists nothing: the lookup's text is the answer.
  routes['GET /api/v4/futures/usdt/account_book'] = [];
  const lookup = await call('exchange_transfer', {
    exchange: 'gate',
    direction: 'to_trading',
    amount: '2.5',
  });
  assert.equal(lookup.status, 'unknown', JSON.stringify(lookup));
  assert.match(lookup.exchangeText, /the Gate lookup by tx_id failed \(code INVALID_KEY: /);
  const status = await call('exchange_transfer_status', { transferId: lookup.transferId });
  assert.match(status.exchangeText, /the Gate lookup by tx_id failed \(code INVALID_KEY: /);
  assert.ok(lookups().length >= 4 && bookReads().length >= 4, 'both Gate reads were answered');
  await session.close();

  const sweep = (texts, where) => {
    for (const text of texts) {
      const value = String(text);
      for (const secret of SECRETS) {
        const at = value.indexOf(secret);
        assert.ok(at < 0, `${where} contains ${secret}: …${value.slice(Math.max(0, at - 160), at + 80)}…`);
        assert.ok(!value.includes(encodeURIComponent(secret)), `${where} contains a secret (URL-encoded)`);
      }
      assert.ok(!value.toLowerCase().includes(BARE), `${where} contains the hot-wallet key`);
    }
  };
  sweep(results, 'a tool result');
  sweep(session.messages, 'an MCP message');
  sweep(w.logs, 'a log line');
  sweep(output, 'process output');
  const transfers = path.join(w.stateDir, 'transfers');
  assert.equal(fs.readdirSync(transfers).filter((name) => name.endsWith('.json')).length, 2);
  for (const file of filesUnder(w.stateDir)) {
    if (fs.statSync(file).isFile()) sweep([fs.readFileSync(file, 'utf8')], `journal file ${file}`);
  }
  // The texts are still Gate's, with the credentials masked.
  for (const answer of [both, lookup, status]) {
    assert.match(
      answer.exchangeText,
      /INVALID_KEY: Invalid key provided: \[redacted\] signed with \[redacted\]/,
    );
  }
});

// Phase C, step 7: withdraw_prepare, withdraw_confirm and withdraw_status on the success, hold, refusal and unknown
// paths, with OKX answers that echo the API key, the secret and the passphrase (a configuration read, the send, the
// history lookup): no secret reaches a result, an MCP message, a log line, the process output or a withdrawals/
// record.
test('Phase C: the withdrawal tools never leak a secret, also when an exchange error echoes the key', async (t) => {
  const { wiredVenue } = await import('./wired.mjs');
  const output = captureProcessOutput(t);
  const SECRETS = [TEST_KEY, BARE, ...Object.values(FAKE_KEYS)];
  const echo = (status, code) => ({
    status,
    text: JSON.stringify({
      code: String(code),
      msg: `rejected ${FAKE_KEYS.OKX_APIKEY} ${FAKE_KEYS.OKX_SECRET} ${FAKE_KEYS.OKX_PASSWORD}`,
      data: [],
    }),
  });
  const history = [];
  const ok = (data) => ({ code: '0', msg: '', data });
  const routes = {
    'GET /api/v5/account/config': ok([{ acctLv: '2' }]),
    'GET /api/v5/asset/balances': ok([{ ccy: 'USDT', availBal: '50', bal: '50' }]),
    'GET /api/v5/asset/currencies': ok([
      {
        ccy: 'USDT',
        chain: 'USDT-Arbitrum One',
        canWd: true,
        fee: '0.1',
        minWd: '1',
        wdTickSz: '6',
        ctAddr: '',
      },
    ]),
    'POST /api/v5/asset/withdrawal': (request) => {
      history.push({
        wdId: '7',
        clientId: request.body.clientId,
        to: request.body.toAddr,
        state: '0',
        txId: '',
      });
      return ok([{ wdId: '7', clientId: request.body.clientId }]);
    },
    'GET /api/v5/asset/withdrawal-history': () => ok(history),
  };
  const okx = await wiredVenue('okx', routes, { password: FAKE_KEYS.OKX_PASSWORD });
  okx.client.enableRateLimit = false;
  const w = await world(t, { exchangeClients: { okx: okx.client } });
  const results = [];
  const session = await w.open();
  const call = async (name, args) => {
    const result = await session.call(name, args);
    results.push(JSON.stringify(result));
    return body(result);
  };

  // Success: plan, card, send, status.
  const planned = await call('withdraw_prepare', { exchange: 'okx', amount: '2' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  const sent = await call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  history[0].state = '2';
  history[0].txId = `0x${'34'.repeat(32)}`;
  await call('withdraw_status', { withdrawalId: planned.withdrawalId });
  // Holds: below the minimum; a configuration read whose error echoes the credentials.
  assert.equal(
    (await call('withdraw_prepare', { exchange: 'okx', amount: '0.5' })).error,
    'WITHDRAW_BELOW_MINIMUM',
  );
  routes['GET /api/v5/asset/currencies'] = echo(401, 50113);
  const readHeld = await call('withdraw_prepare', { exchange: 'okx', amount: '2' });
  assert.equal(readHeld.hold, true, JSON.stringify(readHeld));
  routes['GET /api/v5/asset/currencies'] = ok([
    {
      ccy: 'USDT',
      chain: 'USDT-Arbitrum One',
      canWd: true,
      fee: '0.1',
      minWd: '1',
      wdTickSz: '6',
      ctAddr: '',
    },
  ]);
  // Pending, then a history read whose error echoes the credentials: the pending answer names the failed read with
  // its redacted reason (spec version 2, decision 8).
  const pendingPlan = await call('withdraw_prepare', { exchange: 'okx', amount: '2' });
  const pendingSent = await call('withdraw_confirm', { withdrawalId: pendingPlan.withdrawalId });
  assert.equal(pendingSent.status, 'pending', JSON.stringify(pendingSent));
  routes['GET /api/v5/asset/withdrawal-history'] = echo(401, 50113);
  const unread = await call('withdraw_status', { withdrawalId: pendingPlan.withdrawalId });
  assert.equal(unread.status, 'pending', JSON.stringify(unread));
  assert.equal(unread.lastCheckResult, 'read_failed');
  assert.match(unread.lastCheck, /\[redacted\]/);
  assert.match(unread.message, /\[redacted\]/);
  routes['GET /api/v5/asset/withdrawal-history'] = () => ok(history);
  // Refusal whose message echoes the credentials.
  routes['POST /api/v5/asset/withdrawal'] = echo(200, 58207);
  const refusedPlan = await call('withdraw_prepare', { exchange: 'okx', amount: '2' });
  const refused = await call('withdraw_confirm', { withdrawalId: refusedPlan.withdrawalId });
  assert.equal(refused.status, 'refused', JSON.stringify(refused));
  // Unknown: an undocumented code and an HTTP 5XX, each echoing the credentials; then the history lookup echoes too.
  for (const answer of [echo(200, 59999), echo(503, 50001)]) {
    routes['POST /api/v5/asset/withdrawal'] = answer;
    const plan = await call('withdraw_prepare', { exchange: 'okx', amount: '2' });
    const unknown = await call('withdraw_confirm', { withdrawalId: plan.withdrawalId });
    assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
    routes['GET /api/v5/asset/withdrawal-history'] = echo(401, 50113);
    const status = await call('withdraw_status', { withdrawalId: plan.withdrawalId });
    assert.equal(status.status, 'unknown', JSON.stringify(status));
    assert.match(status.exchangeText, /\[redacted\]/);
    routes['GET /api/v5/asset/withdrawal-history'] = () => ok(history);
  }
  await session.close();

  const sweep = (texts, where) => {
    for (const text of texts) {
      const value = String(text);
      for (const secret of SECRETS) {
        const at = value.indexOf(secret);
        assert.ok(at < 0, `${where} contains ${secret}: …${value.slice(Math.max(0, at - 160), at + 80)}…`);
        assert.ok(!value.includes(encodeURIComponent(secret)), `${where} contains a secret (URL-encoded)`);
      }
      assert.ok(!value.toLowerCase().includes(BARE), `${where} contains the hot-wallet key`);
    }
  };
  sweep(results, 'a tool result');
  sweep(session.messages, 'an MCP message');
  sweep(w.logs, 'a log line');
  sweep(output, 'process output');
  const withdrawals = path.join(w.stateDir, 'withdrawals');
  assert.ok(fs.readdirSync(withdrawals).filter((name) => name.endsWith('.json')).length >= 4);
  for (const file of filesUnder(w.stateDir)) {
    if (fs.statSync(file).isFile()) sweep([fs.readFileSync(file, 'utf8')], `journal file ${file}`);
  }
});

// Phase C, repair round 2: a Bybit refusal quotes Bybit's retMsg in exchangeText. A retMsg that echoes the Bybit
// API key and secret (131002 at the send) is redacted in the withdraw_confirm and withdraw_status results, the MCP
// messages, the log, the process output and the withdrawals/ record.
test("Phase C: a Bybit refusal's retMsg that echoes the key and the secret is redacted", async (t) => {
  const { wiredVenue } = await import('./wired.mjs');
  const { NETWORKS } = await import('../src/networks.mjs');
  const output = captureProcessOutput(t);
  const SECRETS = [TEST_KEY, BARE, ...Object.values(FAKE_KEYS)];
  const ok = (result) => ({ retCode: 0, retMsg: 'OK', result, retExtInfo: {}, time: 1 });
  const chain = (network) => ({
    chain: network.ids.bybit,
    chainWithdraw: '1',
    withdrawFee: '0.8',
    withdrawMin: '1',
    minAccuracy: '6',
    withdrawPercentageFee: '0',
    contractAddress: network.usdt.toLowerCase(),
  });
  const routes = {
    'GET /v5/account/info': ok({ unifiedMarginStatus: 5, marginMode: 'REGULAR_MARGIN' }),
    'GET /v5/asset/transfer/query-account-coin-balance': ok({
      accountType: 'FUND',
      balance: { coin: 'USDT', walletBalance: '50', transferBalance: '50' },
    }),
    'GET /v5/asset/coin/query-info': ok({
      rows: [{ coin: 'USDT', chains: [chain(NETWORKS.bsc), chain(NETWORKS.arbitrum)] }],
    }),
    'POST /v5/asset/withdraw/create': {
      status: 200,
      text: JSON.stringify({
        retCode: 131002,
        retMsg: `Parameter error: apiKey ${FAKE_KEYS.BYBIT_APIKEY} sign ${FAKE_KEYS.BYBIT_SECRET}`,
        result: {},
        retExtInfo: {},
        time: 1,
      }),
    },
    'GET /v5/asset/withdraw/query-record': ok({ rows: [], nextPageCursor: '' }),
  };
  const bybit = await wiredVenue('bybit', routes);
  bybit.client.enableRateLimit = false;
  const w = await world(t, { exchangeClients: { bybit: bybit.client } });
  const results = [];
  const session = await w.open();
  const call = async (name, args) => {
    const result = await session.call(name, args);
    results.push(JSON.stringify(result));
    return body(result);
  };

  const planned = await call('withdraw_prepare', { exchange: 'bybit', amount: '2' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  const refused = await call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
  assert.equal(refused.status, 'refused', JSON.stringify(refused));
  assert.equal(refused.error, 'WITHDRAW_REFUSED');
  assert.match(refused.exchangeText, /"Parameter error: apiKey \[redacted\] sign \[redacted\]"/);
  assert.match(refused.message, /apiKey \[redacted\] sign \[redacted\]/);
  const status = await call('withdraw_status', { withdrawalId: planned.withdrawalId });
  assert.equal(status.status, 'refused', JSON.stringify(status));
  assert.match(status.exchangeText, /apiKey \[redacted\] sign \[redacted\]/);
  assert.equal(bybit.requests.filter((request) => request.path === '/v5/asset/withdraw/create').length, 1);
  await session.close();

  const sweep = (texts, where) => {
    for (const text of texts) {
      const value = String(text);
      for (const secret of SECRETS) {
        const at = value.indexOf(secret);
        assert.ok(at < 0, `${where} contains ${secret}: …${value.slice(Math.max(0, at - 160), at + 80)}…`);
        assert.ok(!value.includes(encodeURIComponent(secret)), `${where} contains a secret (URL-encoded)`);
      }
      assert.ok(!value.toLowerCase().includes(BARE), `${where} contains the hot-wallet key`);
    }
  };
  sweep(results, 'a tool result');
  sweep(session.messages, 'an MCP message');
  sweep(w.logs, 'a log line');
  sweep(output, 'process output');
  const record = fs.readFileSync(
    path.join(w.stateDir, 'withdrawals', `${planned.withdrawalId}.json`),
    'utf8',
  );
  assert.match(record, /apiKey \[redacted\] sign \[redacted\]/);
  for (const file of filesUnder(w.stateDir)) {
    if (fs.statSync(file).isFile()) sweep([fs.readFileSync(file, 'utf8')], `journal file ${file}`);
  }
});

// Follow-up spec v1, decision 2: a Gate parameter refusal (HTTP 400, INVALID_PARAM_VALUE) quotes Gate's message in
// exchangeText. A message that echoes the Gate API key and secret is redacted in the withdraw_confirm and
// withdraw_status results, the MCP messages, the log, the process output and the withdrawals/ record.
test("Phase C follow-up: a Gate parameter refusal's message that echoes the key and the secret is redacted", async (t) => {
  const { wiredVenue } = await import('./wired.mjs');
  const { NETWORKS } = await import('../src/networks.mjs');
  const output = captureProcessOutput(t);
  const SECRETS = [TEST_KEY, BARE, ...Object.values(FAKE_KEYS)];
  const routes = {
    'GET /api/v4/unified/unified_mode': { mode: 'classic', settings: {} },
    'GET /api/v4/spot/accounts': [{ currency: 'USDT', available: '50', locked: '0' }],
    'GET /api/v4/wallet/currency_chains': ['bsc', 'arbitrum'].map((key) => ({
      chain: NETWORKS[key].ids.gate,
      contract_address: NETWORKS[key].usdt,
      is_disabled: 0,
      is_withdraw_disabled: 0,
      decimal: '6',
      withdraw_amount_min: '1',
    })),
    'GET /api/v4/wallet/withdraw_status': [
      {
        currency: 'USDT',
        withdraw_amount_mini: '1',
        withdraw_fix_on_chains: { BSC: '0.8', ARBEVM: '0.8' },
        withdraw_percent_on_chains: { BSC: '0%', ARBEVM: '0%' },
      },
    ],
    'POST /api/v4/withdrawals': {
      status: 400,
      text: JSON.stringify({
        label: 'INVALID_PARAM_VALUE',
        message: `Invalid address: key ${FAKE_KEYS.GATE_APIKEY} sign ${FAKE_KEYS.GATE_SECRET}`,
      }),
    },
    'GET /api/v4/wallet/withdrawals': [],
  };
  const gate = await wiredVenue('gate', routes);
  gate.client.enableRateLimit = false;
  const w = await world(t, { exchangeClients: { gate: gate.client } });
  const results = [];
  const session = await w.open();
  const call = async (name, args) => {
    const result = await session.call(name, args);
    results.push(JSON.stringify(result));
    return body(result);
  };

  const planned = await call('withdraw_prepare', { exchange: 'gate', amount: '2' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  const refused = await call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
  assert.equal(refused.status, 'refused', JSON.stringify(refused));
  assert.equal(refused.error, 'WITHDRAW_REFUSED');
  assert.match(refused.exchangeText, /Gate says "Invalid address: key \[redacted\] sign \[redacted\]"/);
  assert.match(refused.message, /key \[redacted\] sign \[redacted\]/);
  const status = await call('withdraw_status', { withdrawalId: planned.withdrawalId });
  assert.equal(status.status, 'refused', JSON.stringify(status));
  assert.match(status.exchangeText, /key \[redacted\] sign \[redacted\]/);
  assert.equal(gate.requests.filter((request) => request.path === '/api/v4/withdrawals').length, 1);
  await session.close();

  const sweep = (texts, where) => {
    for (const text of texts) {
      const value = String(text);
      for (const secret of SECRETS) {
        const at = value.indexOf(secret);
        assert.ok(at < 0, `${where} contains ${secret}: …${value.slice(Math.max(0, at - 160), at + 80)}…`);
        assert.ok(!value.includes(encodeURIComponent(secret)), `${where} contains a secret (URL-encoded)`);
      }
      assert.ok(!value.toLowerCase().includes(BARE), `${where} contains the hot-wallet key`);
    }
  };
  sweep(results, 'a tool result');
  sweep(session.messages, 'an MCP message');
  sweep(w.logs, 'a log line');
  sweep(output, 'process output');
  const record = fs.readFileSync(
    path.join(w.stateDir, 'withdrawals', `${planned.withdrawalId}.json`),
    'utf8',
  );
  assert.match(record, /key \[redacted\] sign \[redacted\]/);
  for (const file of filesUnder(w.stateDir)) {
    if (fs.statSync(file).isFile()) sweep([fs.readFileSync(file, 'utf8')], `journal file ${file}`);
  }
});

// Redact exchangeCode, decision 2: Gate answers the transfer itself (POST /wallet/transfers) with HTTP 401 and
// a label that is the API key or the secret. failedOutcome takes that label as the exchange's code; it reaches
// no result of exchange_transfer or exchange_transfer_status, no MCP message, no transfers/ record and no log
// line.
test('a Gate transfer refusal whose label is the key or the secret never leaks it through exchangeCode', async (t) => {
  const { wiredVenue } = await import('./wired.mjs');
  const output = captureProcessOutput(t);
  const SECRETS = [TEST_KEY, BARE, ...Object.values(FAKE_KEYS)];
  const routes = {
    'GET /api/v4/unified/unified_mode': { mode: 'classic', settings: {} },
    'GET /api/v4/spot/accounts': [{ currency: 'USDT', available: '20.5', locked: '0', update_id: 1 }],
    'GET /api/v4/futures/usdt/accounts': { total: '9', available: '8.75', currency: 'USDT', bonus: '0' },
    'GET /api/v4/futures/usdt/account_book': [],
  };
  const gate = await wiredVenue('gate', routes);
  gate.client.enableRateLimit = false;
  const w = await world(t, { exchangeClients: { gate: gate.client } });
  const results = [];
  const session = await w.open();
  const call = async (name, args) => {
    const result = await session.call(name, args);
    results.push(JSON.stringify(result));
    return body(result);
  };
  const answers = [];
  for (const credential of [FAKE_KEYS.GATE_APIKEY, FAKE_KEYS.GATE_SECRET]) {
    routes['POST /api/v4/wallet/transfers'] = {
      status: 401,
      text: JSON.stringify({ label: credential, message: 'Invalid key provided' }),
    };
    const sent = await call('exchange_transfer', { exchange: 'gate', direction: 'to_trading', amount: '1' });
    assert.equal(sent.status, 'unknown', JSON.stringify(sent));
    const status = await call('exchange_transfer_status', { transferId: sent.transferId });
    assert.equal(status.status, 'unknown', JSON.stringify(status));
    answers.push(sent, status);
  }
  const posts = gate.requests.filter(
    (request) => request.method === 'POST' && request.path === '/api/v4/wallet/transfers',
  );
  assert.equal(posts.length, 2, 'Gate answered both transfers');
  await session.close();

  const sweep = (texts, where) => {
    for (const text of texts) {
      const value = String(text);
      for (const secret of SECRETS) {
        const at = value.indexOf(secret);
        assert.ok(at < 0, `${where} contains ${secret}: …${value.slice(Math.max(0, at - 160), at + 80)}…`);
        assert.ok(!value.includes(encodeURIComponent(secret)), `${where} contains a secret (URL-encoded)`);
      }
      assert.ok(!value.toLowerCase().includes(BARE), `${where} contains the hot-wallet key`);
    }
  };
  sweep(results, 'a tool result');
  sweep(session.messages, 'an MCP message');
  sweep(w.logs, 'a log line');
  sweep(output, 'process output');
  const transfers = path.join(w.stateDir, 'transfers');
  assert.equal(fs.readdirSync(transfers).filter((name) => name.endsWith('.json')).length, 2);
  for (const file of filesUnder(w.stateDir)) {
    if (fs.statSync(file).isFile()) sweep([fs.readFileSync(file, 'utf8')], `journal file ${file}`);
  }
  // The code is masked where it stood, in the send's answer and, kept in the record, in the status answer.
  for (const [index, answer] of answers.entries()) {
    assert.equal(answer.exchangeCode, '[redacted]', JSON.stringify(answer));
    if (index % 2 === 0) {
      assert.match(answer.exchangeText, /Gate answered the undocumented code \[redacted\]/);
    }
  }
});

/** Spec "Hyperliquid and Aster in fundkit" v2, decision 4: the four keys, each with and without 0x. */
const WALLET_KEYS = [TEST_KEY, HYPERLIQUID_TEST_KEY, ASTER_TEST_KEY, ASTER_API_TEST_KEY].map((key) =>
  key.slice(2).toLowerCase(),
);

function assertNoWalletKey(texts, where) {
  for (const text of texts) {
    const lower = String(text).toLowerCase();
    for (const key of WALLET_KEYS) {
      assert.ok(!lower.includes(key), `${where} contains a wallet key: ${String(text).slice(0, 200)}`);
    }
  }
}

test('decision 4, criterion 3: Hyperliquid and Aster: no wallet key in any result, MCP message, log line, output or journal', async (t) => {
  const output = captureProcessOutput(t);
  // Exchange answers that echo what fundkit sent (signatures, signed bodies, addresses).
  const readable = {
    'GET /api/v3/account': { balances: [{ asset: 'USDT', free: '50', locked: '0' }] },
    'GET /fapi/v3/balance': [{ asset: 'USDT', balance: '300', maxWithdrawAmount: '300' }],
  };
  // `balance`: how Aster answers both balance reads, or null for a readable balance.
  const aster = { transfer: null, withdraw: null, history: [], balance: null };
  const balanceRead = (request) =>
    aster.balance ? aster.balance(request) : readable[`${request.method} ${request.path}`];
  const echo = (request, code) => ({
    status: 400,
    text: JSON.stringify({ code, msg: `echo ${request.rawBody ?? request.rawQuery}` }),
  });
  const w = await walletWorld(t, {
    asterStepWaitMs: 100,
    asterRoutes: {
      'GET /api/v3/account': balanceRead,
      'GET /fapi/v3/balance': balanceRead,
      'POST /fapi/v3/asset/wallet/transfer': (request) => aster.transfer(request),
      'POST /fapi/v3/aster/user-withdraw-info': {
        userRemainingDailyLimit: '9000',
        balances: {
          USDT: {
            chainBalances: {
              56: { perpMaxWithdrawAmount: '300', chainLimit: '800', withdrawFee: '0.5' },
              42161: { perpMaxWithdrawAmount: '300', chainLimit: '800', withdrawFee: '0.5' },
            },
          },
        },
      },
      'POST /fapi/v3/aster/user-withdraw': (request) => aster.withdraw(request),
      'POST /fapi/v3/aster/deposit-withdraw-history': () => aster.history,
    },
  });
  const results = [];
  let session = await w.open();
  const call = async (name, args) => {
    const result = await session.call(name, args);
    results.push(JSON.stringify(result));
    return body(result);
  };

  // Hyperliquid: balances (readable and not), transfers (not needed), top-up (refused, sent, unknown, credited).
  await call('exchange_balances', { exchange: 'hyperliquid' });
  w.scenario.mode = 'portfolioMargin';
  await call('exchange_balances', { exchange: 'hyperliquid' });
  await call('topup_prepare', { exchange: 'hyperliquid', amount: '6' });
  w.scenario.mode = 'unifiedAccount';
  await call('exchange_transfer', { exchange: 'hyperliquid', direction: 'to_trading', amount: '1' });
  await call('exchange_transfer_status', { transferId: `tr-${'0'.repeat(32)}` });
  await call('topup_prepare', { exchange: 'hyperliquid', amount: '1' });
  const hlPlan = await call('topup_prepare', { exchange: 'hyperliquid', amount: '6' });
  const hlSent = await call('topup_confirm', { planId: hlPlan.plan.planId });
  const raw = JSON.parse(
    fs.readFileSync(path.join(w.stateDir, 'plans', `${hlPlan.plan.planId}.json`), 'utf8'),
  ).tx.raw;
  await call('topup_status', { planId: hlPlan.plan.planId });
  w.scenario.messages = () => ({ status: 200, text: JSON.stringify({ messages: [circleMessage(raw)] }) });
  w.scenario.hyperEvm.receipts[`0x${'51'.repeat(32)}`] = mintReceipt({ minted: 5_800_000n });
  w.scenario.ledger = [ledgerSend({ amount: '5.8', time: Number(w.scenario.hyperEvm.blockTime) * 1000 })];
  await call('topup_status', { planId: hlPlan.plan.planId });
  assert.equal(hlSent.status, 'sent');
  w.proxy.fault = 'error';
  const hlUnknown = await call('topup_prepare', { exchange: 'hyperliquid', amount: '3' });
  assert.equal((await call('topup_confirm', { planId: hlUnknown.plan.planId })).status, 'unknown');
  w.proxy.fault = null;
  // Hyperliquid withdrawals: held (1 USDC), refused (an answer echoing the action), unknown (lost), pending, status.
  await call('withdraw_prepare', { exchange: 'hyperliquid', amount: '1' });
  for (const answer of [
    (request) => ({ status: 'err', response: `echo ${request.rawBody}` }),
    lostAnswer,
    () => ({ status: 'ok', response: { type: 'default' } }),
  ]) {
    w.scenario.exchange = answer;
    const planned = await call('withdraw_prepare', { exchange: 'hyperliquid', amount: '3' });
    await call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
    await call('withdraw_status', { withdrawalId: planned.withdrawalId });
  }

  // Decision 8: every Hyperliquid result and card so far names USDC, never USDT.
  for (const text of [...results, ...session.cards.map((card) => card.message)]) {
    assert.doesNotMatch(text, /USDT/);
  }

  // Aster: the balance reads and the read before a top-up's card: refused with an echo (-1000: the API wallet is not
  // approved; -5050: before the first deposit, which still plans; another code), and lost.
  for (const [answer, error] of [
    [(request) => echo(request, -1000), 'ASTER_API_WALLET_NOT_APPROVED'],
    [(request) => echo(request, -5050), undefined],
    [(request) => echo(request, -1022), 'EXCHANGE_ERROR'],
    [lostAnswer, 'EXCHANGE_ERROR'],
  ]) {
    aster.balance = answer;
    await call('exchange_balances', { exchange: 'aster' });
    await call('exchange_transfer', { exchange: 'aster', direction: 'to_deposit', amount: '1' });
    await call('withdraw_prepare', { exchange: 'aster', amount: '5', network: 'arbitrum' });
    const planned = await call('topup_prepare', { exchange: 'aster', amount: '5', network: 'bsc' });
    assert.equal(planned.error, error, JSON.stringify(planned));
  }
  aster.balance = null;

  const last = { transferId: null, withdrawalId: null };
  // Aster: balances; transfers done, refused with an echo, unknown; top-up with both steps; held for gas.
  await call('exchange_balances', { exchange: 'aster' });
  for (const answer of [
    () => ({ tranId: 1, status: 'SUCCESS' }),
    (request) => echo(request, -2015),
    lostAnswer,
  ]) {
    aster.transfer = answer;
    const moved = await call('exchange_transfer', {
      exchange: 'aster',
      direction: 'to_trading',
      amount: '1',
    });
    await call('exchange_transfer_status', { transferId: moved.transferId });
    last.transferId = moved.transferId;
  }
  const astPlan = await call('topup_prepare', { exchange: 'aster', amount: '5', network: 'bsc' });
  const astSent = await call('topup_confirm', { planId: astPlan.plan.planId });
  assert.equal(astSent.step2?.status, 'sent', JSON.stringify(astSent));
  aster.history = [
    {
      id: '1',
      type: 'DEPOSIT',
      asset: 'USDT',
      amount: '5',
      state: 'SUCCESS',
      txHash: astSent.step2.txHash,
      time: 1,
      chainId: 56,
      accountType: 'perp',
    },
  ];
  await call('topup_status', { planId: astPlan.plan.planId });
  await w.chains.bsc.anvil.client.setBalance({ address: ASTER_TEST_ADDRESS, value: 0n });
  await call('topup_prepare', { exchange: 'aster', amount: '5', network: 'bsc' });
  await call('withdraw_prepare', { exchange: 'aster', amount: '5', network: 'bsc' });
  await w.chains.bsc.anvil.client.setBalance({ address: ASTER_TEST_ADDRESS, value: 10n ** 18n });
  // Aster withdrawals: refused with an echo, unknown (lost), pending.
  for (const answer of [
    (request) => echo(request, -2015),
    lostAnswer,
    () => ({ withdrawId: '9', hash: `0x${'a6'.repeat(32)}` }),
  ]) {
    aster.withdraw = answer;
    const planned = await call('withdraw_prepare', { exchange: 'aster', amount: '5', network: 'arbitrum' });
    await call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
    await call('withdraw_status', { withdrawalId: planned.withdrawalId });
    last.withdrawalId = planned.withdrawalId;
  }

  // Without the Aster API wallet key (a new server on the same journal): every Aster tool names the missing secret.
  const openWithdrawal = await call('withdraw_prepare', {
    exchange: 'aster',
    amount: '5',
    network: 'arbitrum',
  });
  const openPlan = await call('topup_prepare', { exchange: 'aster', amount: '5', network: 'bsc' });
  const messages = [...session.messages];
  await session.close();
  delete w.doppler.secrets.ASTER_API_WALLET_PRIVATE_KEY;
  session = await w.open();
  for (const [name, args] of [
    ['exchange_balances', { exchange: 'aster' }],
    ['exchange_transfer', { exchange: 'aster', direction: 'to_trading', amount: '1' }],
    ['topup_prepare', { exchange: 'aster', amount: '5', network: 'bsc' }],
    ['topup_confirm', { planId: openPlan.plan.planId }],
    ['topup_status', { planId: astPlan.plan.planId }],
    ['withdraw_prepare', { exchange: 'aster', amount: '5', network: 'arbitrum' }],
    ['withdraw_confirm', { withdrawalId: openWithdrawal.withdrawalId }],
    ['withdraw_status', { withdrawalId: last.withdrawalId }],
    ['exchange_transfer_status', { transferId: last.transferId }],
  ]) {
    const answer = await call(name, args);
    assert.equal(answer.error, 'CREDENTIALS_NEEDED', `${name}: ${JSON.stringify(answer)}`);
  }
  messages.push(...session.messages);

  assertNoWalletKey(results, 'a tool result');
  assertNoWalletKey(messages, 'an MCP message');
  assertNoWalletKey(w.logs, 'a log line');
  assertNoWalletKey(output, 'process output');
  for (const file of filesUnder(w.stateDir)) {
    if (fs.statSync(file).isFile()) {
      assertNoWalletKey([fs.readFileSync(file, 'utf8')], `journal file ${file}`);
    }
  }
  // The sweep saw the signatures and signed bodies the exchanges echoed (it searched real content).
  assert.ok(results.some((text) => text.includes('userSignature') || text.includes('signature')));
});
