// Follow-ups after slice 2 (spec v2): credential decisions.
// 4: a failed signer restart still drops the Doppler-sourced keys; `lastProblem` names the dropped
//    exchanges and says to connect Doppler again, and is cleared after a successful Doppler load.
// 5: a partial Doppler load keeps the accepted exchanges' keys; the refused exchange is named with
//    DOPPLER_VALUE_REFUSED, never its value; the request's own exchange refused is the answer.
// 6: manual entry without a Doppler session asks for the Doppler Service Token first.
// 18: no wallet-secret detection: only the format checks remain.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { codedError } from '../src/errors.mjs';
import * as fields from '../src/credentials/fields.mjs';
import { intakeDoppler, intakeSecretFile } from '../src/credentials/intake.mjs';
import { runIntake } from '../src/credentials/intake-client.mjs';
import { CredentialSession } from '../src/credentials/session.mjs';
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

const BARE = TEST_KEY.slice(2);
/** Not one word of visible ASCII: refused by the format check on every field. */
const NOT_A_KEY = 'two words';
const bytes = (value) => Buffer.from(value, 'utf8');

/** A fake signer factory; `fail` makes the next starts throw SIGNER_FAILED. */
function fakeSigners() {
  const state = { starts: 0, fail: false, current: null };
  state.start = async () => {
    state.starts += 1;
    if (state.fail) throw codedError('SIGNER_FAILED', 'the signer could not start');
    const exits = [];
    state.current = {
      address: TEST_KEY_ADDRESS,
      onExit: (handler) => exits.push(handler),
      close() {
        for (const handler of exits.splice(0)) handler(0);
      },
    };
    return state.current;
  };
  return state;
}

async function setUp(t, secrets = FAKE_KEYS) {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets });
  t.after(() => doppler.close());
  const signers = fakeSigners();
  const requests = [];
  const intake = (request) => {
    requests.push(structuredClone(request));
    return runIntake(request);
  };
  const credentials = new CredentialSession({
    env: { FUNDKIT_DOPPLER_API: doppler.url },
    startSigner: signers.start,
    intake,
    dopplerIntake: intake,
  });
  t.after(() => credentials.close());
  const submit = (step, value) =>
    credentials.submit({ stepId: step.stepId, file: deliverSecret(privateDir(), value) });
  const connectDoppler = async (exchanges, resume) => {
    const started = await credentials.start({ provider: 'doppler', exchanges, resume });
    if (started.status === 'ready') return started;
    return submit(started.secretStep, token);
  };
  return { token, doppler, signers, credentials, requests, submit, connectDoppler };
}

// --- Decision 4 ---------------------------------------------------------------------------------

test('decision 4: a failed signer restart drops the Doppler keys; lastProblem names them and says to connect again', async (t) => {
  const world = await setUp(t);
  const ready = await world.connectDoppler(['binance', 'gate']);
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  assert.equal((await world.credentials.keysFor('binance')).source, 'doppler');
  world.signers.current.close();
  world.signers.fail = true;
  assert.equal(await world.credentials.ensureSigner(), null);
  assert.equal(world.credentials.hasDoppler(), false);
  assert.equal(await world.credentials.keysFor('binance'), null, 'Doppler keys are still dropped');
  assert.match(world.credentials.lastProblem, /Binance, Gate/);
  assert.match(world.credentials.lastProblem, /connect the Doppler Service Token again/);
  assert.match(world.credentials.lastProblem, /SIGNER_FAILED/);
  // The next CREDENTIALS_NEEDED answer carries it.
  const needed = world.credentials.credentialsNeeded(['binance'], { why: world.credentials.lastProblem });
  assert.match(needed.message, /connect the Doppler Service Token again/);
  // Cleared after a successful Doppler load.
  world.signers.fail = false;
  const again = await world.connectDoppler(['binance']);
  assert.equal(again.status, 'ready', JSON.stringify(again));
  assert.equal(world.credentials.lastProblem ?? null, null);
});

test('decision 4: a later Doppler read failure is cleared by the next successful read', async (t) => {
  const world = await setUp(t, { ...FAKE_KEYS, BYBIT_SECRET: undefined });
  delete world.doppler.secrets.BYBIT_SECRET;
  assert.equal((await world.connectDoppler(['binance'])).status, 'ready');
  assert.equal(await world.credentials.keysFor('bybit'), null);
  assert.match(world.credentials.lastProblem, /BYBIT_SECRET/);
  world.doppler.secrets.BYBIT_SECRET = FAKE_KEYS.BYBIT_SECRET;
  assert.equal((await world.credentials.keysFor('bybit')).source, 'doppler');
  assert.equal(world.credentials.lastProblem ?? null, null);
});

test('decision 4: docs/secrets.md and AGENTS.md no longer say Doppler is read "on every later read"', () => {
  for (const file of ['docs/secrets.md', 'AGENTS.md']) {
    const text = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\s+/g, ' ');
    assert.doesNotMatch(text, /every later read/, file);
  }
});

// --- Decision 5 ---------------------------------------------------------------------------------

test('decision 5: intakeDoppler returns the accepted values and names the refused secret, never its value', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets: { ...FAKE_KEYS, GATE_SECRET: NOT_A_KEY } });
  t.after(() => doppler.close());
  const answer = await intakeDoppler({
    kind: 'doppler',
    token,
    api: doppler.url,
    names: ['BINANCE_APIKEY', 'BINANCE_SECRET', 'GATE_APIKEY', 'GATE_SECRET'],
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(Object.keys(answer.values).sort(), ['BINANCE_APIKEY', 'BINANCE_SECRET', 'GATE_APIKEY']);
  assert.equal(answer.refused.length, 1);
  assert.equal(answer.refused[0].name, 'GATE_SECRET');
  assert.ok(!JSON.stringify(answer).includes(NOT_A_KEY), 'the refused value is never in the answer');
});

test('decision 5: a partial Doppler connect keeps the accepted exchanges; the refused one is named, never its value', async (t) => {
  const world = await setUp(t, { ...FAKE_KEYS, GATE_SECRET: NOT_A_KEY });
  const ready = await world.connectDoppler(['binance', 'gate', 'bybit']);
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  assert.deepEqual(
    ready.refused.map((entry) => [entry.exchange, entry.error]),
    [['gate', 'DOPPLER_VALUE_REFUSED']],
  );
  assert.match(ready.refused[0].message, /GATE_SECRET/);
  assert.ok(!JSON.stringify(ready).includes(NOT_A_KEY));
  assert.equal(world.credentials.hasDoppler(), true);
  assert.equal((await world.credentials.keysFor('binance')).apiKey, FAKE_KEYS.BINANCE_APIKEY);
  assert.equal((await world.credentials.keysFor('bybit')).apiKey, FAKE_KEYS.BYBIT_APIKEY);
  assert.equal(await world.credentials.keysFor('gate'), null);
  assert.ok(!world.credentials.values().includes(NOT_A_KEY), 'the refused value never reached this process');
  assert.ok(
    !world.credentials.values().includes(FAKE_KEYS.GATE_APIKEY),
    'nothing of the refused exchange is kept',
  );
  // Fixed in Doppler, the next read for Gate accepts it.
  world.doppler.secrets.GATE_SECRET = FAKE_KEYS.GATE_SECRET;
  assert.equal((await world.credentials.keysFor('gate')).secret, FAKE_KEYS.GATE_SECRET);
});

test("decision 5: the request's own exchange refused is the answer, over MCP too", async (t) => {
  const world = await setUp(t, { ...FAKE_KEYS, GATE_SECRET: NOT_A_KEY });
  const resume = { tool: 'topup_prepare', arguments: { exchange: 'gate', amount: '2' } };
  const refused = await world.connectDoppler(['gate'], resume);
  assert.equal(refused.error, 'DOPPLER_VALUE_REFUSED', JSON.stringify(refused));
  assert.match(refused.message, /GATE_SECRET/);
  assert.ok(refused.choiceStep, 'the choice is offered again');
  assert.deepEqual(refused.resume, resume);
  assert.ok(!JSON.stringify(refused).includes(NOT_A_KEY));
  assert.equal(world.credentials.hasDoppler(), true, 'the session is ready with the accepted part');

  // Over MCP with the real signer: a later topup_prepare for the refused exchange answers the refusal.
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { ...FAKE_KEYS, HOT_WALLET_PRIVATE_KEY: TEST_KEY, GATE_SECRET: NOT_A_KEY },
  });
  t.after(() => doppler.close());
  const session = await connect({ env: { PATH: process.env.PATH, FUNDKIT_DOPPLER_API: doppler.url } });
  t.after(() => session.close());
  const card = body(
    await session.call('fundkit_credentials', { provider: 'doppler', exchanges: ['binance'] }),
  );
  const ready = body(
    await session.call('fundkit_secret_submit', {
      stepId: card.secretStep.stepId,
      file: deliverSecret(privateDir(), token),
    }),
  );
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  const prepared = body(await session.call('topup_prepare', { exchange: 'gate', amount: '2' }));
  assert.equal(prepared.error, 'DOPPLER_VALUE_REFUSED', JSON.stringify(prepared));
  assert.match(prepared.message, /GATE_SECRET/);
  assert.ok(prepared.choiceStep);
  for (const message of session.messages) assert.ok(!message.includes(NOT_A_KEY));
});

// --- Decision 6 ---------------------------------------------------------------------------------

test('decision 6: manual entry without a Doppler session asks for the Doppler Service Token first, then the key cards', async (t) => {
  const world = await setUp(t);
  const resume = { tool: 'topup_prepare', arguments: { exchange: 'binance', amount: '2' } };
  const first = await world.credentials.start({ provider: 'manual', exchanges: ['binance'], resume });
  assert.equal(first.status, 'secret-needed', JSON.stringify(first));
  assert.equal(first.provider, 'manual');
  assert.equal(first.secretStep.request.label, 'Doppler Service Token');
  const keyCard = await world.submit(first.secretStep, world.token);
  assert.equal(keyCard.status, 'secret-needed', JSON.stringify(keyCard));
  assert.equal(keyCard.secretStep.request.label, 'Binance API key');
  assert.equal(world.credentials.hasDoppler(), true);
  assert.equal(world.signers.starts, 1);
  // The exchange keys are not read from Doppler: the operator chose manual entry.
  assert.ok(world.requests.every((request) => request.kind !== 'doppler'));
  const secretCard = await world.submit(keyCard.secretStep, FAKE_KEYS.BINANCE_APIKEY);
  assert.equal(secretCard.secretStep.request.label, 'Binance API secret');
  const ready = await world.submit(secretCard.secretStep, FAKE_KEYS.BINANCE_SECRET);
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  assert.deepEqual(ready.connected, ['binance']);
  assert.deepEqual(ready.resume, resume);
  assert.equal((await world.credentials.keysFor('binance')).source, 'manual');
  // With a Doppler session, manual entry opens the key card directly.
  const direct = await world.credentials.start({ provider: 'manual', exchanges: ['bybit'] });
  assert.equal(direct.secretStep.request.label, 'Bybit API key');
});

test('decision 6: a cancelled or refused token card before manual entry keeps nothing', async (t) => {
  const world = await setUp(t);
  const first = await world.credentials.start({ provider: 'manual', exchanges: ['binance'] });
  assert.equal(world.credentials.cancel({ stepId: first.secretStep.stepId }).status, 'cancelled');
  assert.equal(world.credentials.hasDoppler(), false);
  const again = await world.credentials.start({ provider: 'manual', exchanges: ['binance'] });
  const file = deliverSecret(privateDir(), FAKE_KEYS.BINANCE_APIKEY);
  t.after(() => fs.rmSync(file, { force: true }));
  const refused = await world.credentials.submit({ stepId: again.secretStep.stepId, file });
  assert.equal(refused.error, 'TOKEN_FORMAT', JSON.stringify(refused));
  assert.equal(world.credentials.hasDoppler(), false);
  assert.equal(await world.credentials.keysFor('binance'), null);
});

// --- Decision 18 --------------------------------------------------------------------------------

test('decision 18: no wallet-secret detection; values of the right field shape are accepted', () => {
  assert.equal(fields.walletSecretProblem, undefined, 'walletSecretProblem is removed');
  const base58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const accepted = {
    '64 hex digits (the hot wallet key itself)': BARE,
    '64 hex digits, upper case': BARE.toUpperCase(),
    '0x and 64 hex digits': TEST_KEY,
    '128 hex digits': `${BARE}${BARE}`,
    'a 12-word phrase joined by hyphens': Array.from({ length: 12 }, () => 'abandon').join('-'),
    'an xprv': `xprv${base58.repeat(2).slice(0, 107)}`,
  };
  for (const [name, value] of Object.entries(accepted)) {
    for (const field of ['apiKey', 'secret', 'password']) {
      assert.equal(fields.fieldBytesProblem(field, bytes(value)), null, `${field}: ${name}`);
    }
  }
  // Only the format check refuses: a phrase with spaces and a PEM block are not one word.
  const pem = `-----BEGIN EC PRIVATE KEY-----\n${'A'.repeat(64)}\n-----END EC PRIVATE KEY-----`;
  for (const value of [Array.from({ length: 12 }, () => 'abandon').join(' '), pem]) {
    const problem = fields.fieldBytesProblem('secret', bytes(value));
    assert.equal(problem, 'an API secret is one word of 8 to 512 visible ASCII characters');
  }
  assert.equal(
    fields.fieldBytesProblem('password', bytes('abc')),
    'an API passphrase is one word of 4 to 512 visible ASCII characters',
  );
  assert.equal(fields.isServiceTokenBytes(bytes(testToken())), true);
});

test('decision 18: the intake takes no hot-wallet address; a 64-hex secret is accepted on cards and from Doppler', async (t) => {
  const world = await setUp(t, { ...FAKE_KEYS, GATE_SECRET: BARE });
  const ready = await world.connectDoppler(['gate']);
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  assert.equal((await world.credentials.keysFor('gate')).secret, BARE);
  let reply = await world.credentials.start({ provider: 'manual', exchanges: ['bitget'] });
  for (const value of [FAKE_KEYS.BITGET_APIKEY, BARE.toUpperCase(), FAKE_KEYS.BITGET_PASSWORD]) {
    reply = await world.submit(reply.secretStep, value);
  }
  assert.equal(reply.status, 'ready', JSON.stringify(reply));
  assert.equal((await world.credentials.keysFor('bitget')).secret, BARE.toUpperCase());
  for (const request of world.requests) assert.equal('hotWallet' in request, false, JSON.stringify(request));
  // A token card still takes only a Doppler Service Token.
  const file = deliverSecret(privateDir(), TEST_KEY);
  t.after(() => fs.rmSync(file, { force: true }));
  const token = intakeSecretFile({ file, card: 'token', notBefore: 0 });
  assert.equal(token.code, 'TOKEN_FORMAT');
  assert.equal(token.problem, 'the value is not a Doppler Service Token (dp.st.…)');
});
