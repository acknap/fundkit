// Repair round 7, F6: exchange credentials from Doppler are downloaded and checked in the intake
// process, never in the MCP process. The intake runs the same format checks as for a card on each
// value and returns to the MCP process only accepted exchange values and, for a refused value, its
// name and why, both when the Doppler Service Token is connected and on any later reload. On 670d068
// the MCP process downloaded the secrets itself. Follow-ups, decision 18: fundkit no longer looks
// for wallet secrets; here a value that holds the wallet key but is not one word (so the format
// check refuses it) shows that a refused value still never reaches the MCP process (decision 5).
//
// Instrumentation of the process boundary: every HTTP response this (MCP) process receives through
// fetch is recorded, and every chunk the intake process sends back (runIntake's onData).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CredentialSession } from '../src/credentials/session.mjs';
import { runIntake } from '../src/credentials/intake-client.mjs';
import { deliverSecret, FAKE_KEYS, privateDir, startFakeDoppler, TEST_KEY, testToken } from './helpers.mjs';

const BARE = TEST_KEY.slice(2).toLowerCase();

/** Every response body this process receives through fetch, as bytes. */
function watchFetch(t) {
  const bodies = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    const response = await original(...args);
    bodies.push(Buffer.from(await response.clone().arrayBuffer()));
    return response;
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return bodies;
}

function assertNoKey(chunks, where) {
  const all = Buffer.concat(chunks);
  const text = all.toString('latin1').toLowerCase();
  for (let i = 0; i + 8 <= BARE.length; i += 1) {
    assert.ok(!text.includes(BARE.slice(i, i + 8)), `a fragment of the wallet key reached ${where}`);
  }
  const keyBytes = Buffer.from(BARE, 'hex');
  for (let i = 0; i + 4 <= keyBytes.length; i += 1) {
    assert.equal(all.indexOf(keyBytes.subarray(i, i + 4)), -1, `raw key bytes reached ${where}`);
  }
}

async function setUp(t, secrets) {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets });
  t.after(() => doppler.close());
  const fetched = watchFetch(t);
  const received = [];
  const pids = [];
  const credentials = new CredentialSession({
    env: { FUNDKIT_DOPPLER_API: doppler.url },
    startSigner: null,
    dopplerIntake: (request) =>
      runIntake(request, {
        onData: (chunk) => received.push(Buffer.from(chunk)),
        onSpawn: (pid) => pids.push(pid),
      }),
  });
  t.after(() => credentials.close());
  const connect = async (exchanges) => {
    const started = await credentials.start({ provider: 'doppler', exchanges });
    const file = deliverSecret(privateDir(), token);
    return credentials.submit({ stepId: started.secretStep.stepId, file });
  };
  return { doppler, fetched, received, pids, credentials, connect };
}

test('F6: a refused BINANCE_APIKEY holding the wallet key is refused on connect; none of its bytes reach the MCP process', async (t) => {
  const world = await setUp(t, { ...FAKE_KEYS, BINANCE_APIKEY: `key ${TEST_KEY}` });
  const answer = await world.connect(['binance']);
  assert.equal(answer.error, 'DOPPLER_VALUE_REFUSED', JSON.stringify(answer));
  assert.match(answer.message, /BINANCE_APIKEY/);
  assert.match(answer.message, /one word/);
  assert.ok(answer.choiceStep, 'the choice is offered again');
  assert.ok(
    world.doppler.requests.some((request) => request.names.includes('BINANCE_APIKEY')),
    'Doppler was read',
  );
  assert.ok(world.pids.length >= 1 && world.pids.every((pid) => pid !== process.pid), 'read in the intake');
  assertNoKey(world.fetched, 'the MCP process through fetch');
  assertNoKey(world.received, 'the MCP process over the intake channel');
  assertNoKey([Buffer.from(JSON.stringify(answer))], 'the answer');
  assertNoKey([Buffer.from(world.credentials.values().join('\n'))], 'the session');
  // Decision 5: the Doppler session stays connected; no Binance keys are kept.
  assert.equal(world.credentials.hasDoppler(), true);
  assert.equal(await world.credentials.keysFor('binance'), null);
  assertNoKey(world.received, 'the MCP process over the intake channel after a later read');
});

test('F6: on a later reload (another exchange read after connecting), a refused value in Doppler is refused the same way', async (t) => {
  const world = await setUp(t, { ...FAKE_KEYS, BINANCE_SECRET: `seed: ${TEST_KEY}` });
  const ready = await world.connect(['bybit']);
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  assert.deepEqual(await world.credentials.keysFor('bybit'), {
    apiKey: FAKE_KEYS.BYBIT_APIKEY,
    secret: FAKE_KEYS.BYBIT_SECRET,
    source: 'doppler',
  });
  assert.equal(await world.credentials.keysFor('binance'), null);
  assert.match(world.credentials.lastProblem, /BINANCE_SECRET/);
  assert.match(world.credentials.lastProblem, /one word/);
  assert.ok(world.doppler.requests.some((request) => request.names.includes('BINANCE_SECRET')));
  assertNoKey(world.fetched, 'the MCP process through fetch');
  assertNoKey(world.received, 'the MCP process over the intake channel');
  assertNoKey([Buffer.from(world.credentials.values().join('\n'))], 'the session');
  // Accepted values still arrive, only through the intake channel.
  assert.ok(Buffer.concat(world.received).includes(FAKE_KEYS.BYBIT_APIKEY));
  assert.equal(
    world.fetched.some((body) => body.includes(FAKE_KEYS.BYBIT_APIKEY)),
    false,
    'the MCP process downloaded nothing from Doppler itself',
  );
});

test('F6: Doppler errors from the intake keep their codes (missing secret, rejected token)', async (t) => {
  const world = await setUp(t, { BYBIT_APIKEY: FAKE_KEYS.BYBIT_APIKEY });
  const missing = await world.connect(['bybit']);
  assert.equal(missing.error, 'MISSING_SECRETS', JSON.stringify(missing));
  assert.match(missing.message, /BYBIT_SECRET/);
  world.doppler.status = 401;
  const rejected = await world.connect(['bybit']);
  assert.equal(rejected.error, 'TOKEN_REJECTED', JSON.stringify(rejected));
});
