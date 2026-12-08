import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { choiceStep, tokenSecretStep } from '../src/credentials/steps.mjs';
import {
  body,
  connect,
  deliverSecret,
  FAKE_KEYS,
  privateDir,
  startFakeDoppler,
  testToken,
} from './helpers.mjs';

const RESUME = { tool: 'topup_prepare', arguments: { exchange: 'binance', amount: '2' } };

test('choiceStep: one question, Doppler Service Token first and default, manual second', () => {
  const step = choiceStep({ exchanges: ['binance', 'bybit'], resume: RESUME });
  assert.deepEqual(
    step.options.map((option) => [option.id, option.label, option.default]),
    [
      ['doppler', 'Doppler Service Token', true],
      ['manual', 'Enter exchange API credentials manually', false],
    ],
  );
  assert.deepEqual(step.options[0].then, {
    tool: 'fundkit_credentials',
    arguments: { provider: 'doppler', exchanges: ['binance', 'bybit'], resume: RESUME },
  });
  assert.equal(step.options[1].then.arguments.provider, 'manual');
  assert.match(step.question, /Binance, Bybit are not connected/);
  assert.match(step.options[0].description, /BINANCE_APIKEY, BINANCE_SECRET, BYBIT_APIKEY, BYBIT_SECRET/);
});

// Round 13 (live check): the owner connected Doppler with exchanges ["binance"], and the option and
// the card said fundkit "reads only BINANCE_APIKEY, BINANCE_SECRET"; a Bybit plan then read the Bybit
// pair from the same config without asking. A Doppler session reads any exchange's pair when a
// request needs it, so the texts name every exchange secret fundkit reads from the config.
test('Doppler option and token card name every exchange secret fundkit reads, whatever exchanges were requested', () => {
  const all = /BINANCE_APIKEY, BINANCE_SECRET, BYBIT_APIKEY, BYBIT_SECRET/;
  for (const exchanges of [['binance'], ['bybit'], ['binance', 'bybit']]) {
    const option = choiceStep({ exchanges }).options[0];
    assert.equal(option.id, 'doppler');
    assert.match(option.description, all, exchanges.join(','));
    assert.match(option.description, /reads only the exchange API credentials/);
    assert.match(option.description, /an exchange's pair when a request needs that exchange/);
    assert.match(option.description, /WALLET_PRIVATE_KEY/);
    const card = tokenSecretStep({ id: 'step', expiresAt: Date.now() + 60_000, exchanges });
    assert.match(card.request.reason, all, exchanges.join(','));
    assert.match(card.request.reason, /reads from it only/);
    assert.match(card.request.reason, /WALLET_PRIVATE_KEY/);
  }
});

test('Doppler: one token card; the fetch names only the exchange secrets; the file is read once and deleted', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets: { ...FAKE_KEYS, WALLET_PRIVATE_KEY: 'x' } });
  const signerStarts = [];
  const session = await connect({
    env: { FUNDKIT_DOPPLER_API: doppler.url },
    startSigner: async (given) => {
      signerStarts.push(given === token);
      return { address: '0x0000000000000000000000000000000000000001', close() {} };
    },
  });
  t.after(async () => {
    await session.close();
    await doppler.close();
  });
  const dir = privateDir();

  const started = body(
    await session.call('fundkit_credentials', {
      provider: 'doppler',
      exchanges: ['binance', 'bybit'],
      resume: RESUME,
    }),
  );
  assert.equal(started.status, 'secret-needed');
  assert.equal(started.secretStep.hostTool, 'request_secret');
  assert.equal(started.secretStep.request.label, 'Doppler Service Token');
  assert.equal(started.secretStep.request.delivery, 'file');

  const file = deliverSecret(dir, token);
  const ready = await session.call('fundkit_secret_submit', { stepId: started.secretStep.stepId, file });
  const readyBody = body(ready);
  assert.equal(readyBody.status, 'ready', JSON.stringify(readyBody));
  assert.deepEqual(readyBody.resume, RESUME);
  assert.equal(fs.existsSync(file), false, 'the token file is deleted');
  assert.deepEqual(signerStarts, [true]);
  assert.equal(doppler.requests.length, 1);
  assert.deepEqual(doppler.requests[0].names, [
    'BINANCE_APIKEY',
    'BINANCE_SECRET',
    'BYBIT_APIKEY',
    'BYBIT_SECRET',
  ]);
  assert.ok(!doppler.requests[0].names.includes('WALLET_PRIVATE_KEY'));

  const again = body(
    await session.call('fundkit_secret_submit', { stepId: started.secretStep.stepId, file }),
  );
  assert.notEqual(again.status, 'ready');

  for (const message of session.messages) {
    assert.ok(!message.includes(token), 'the token never appears in an MCP message');
    for (const value of Object.values(FAKE_KEYS)) assert.ok(!message.includes(value));
  }
});

test('Doppler: a rejected token keeps nothing and offers the choice again', async (t) => {
  const doppler = await startFakeDoppler({ token: testToken(), secrets: FAKE_KEYS });
  const session = await connect({ env: { FUNDKIT_DOPPLER_API: doppler.url }, startSigner: null });
  t.after(async () => {
    await session.close();
    await doppler.close();
  });
  const started = body(
    await session.call('fundkit_credentials', { provider: 'doppler', exchanges: ['binance'] }),
  );
  const wrong = testToken();
  const file = deliverSecret(privateDir(), wrong);
  const result = await session.call('fundkit_secret_submit', { stepId: started.secretStep.stepId, file });
  const answer = body(result);
  assert.equal(result.isError, true);
  assert.equal(answer.error, 'TOKEN_REJECTED');
  assert.equal(answer.choiceStep.options[0].id, 'doppler');
  assert.equal(fs.existsSync(file), false);
  assert.ok(!JSON.stringify(answer).includes(wrong));
});

test('manual entry: cards key -> secret per exchange, in order; values never echoed', async (t) => {
  const session = await connect({ env: {} });
  t.after(() => session.close());
  const dir = privateDir();
  const values = {
    'Binance API key': FAKE_KEYS.BINANCE_APIKEY,
    'Binance API secret': FAKE_KEYS.BINANCE_SECRET,
    'Bybit API key': FAKE_KEYS.BYBIT_APIKEY,
    'Bybit API secret': FAKE_KEYS.BYBIT_SECRET,
  };
  let reply = body(
    await session.call('fundkit_credentials', {
      provider: 'manual',
      exchanges: ['binance', 'bybit'],
      resume: RESUME,
    }),
  );
  const labels = [];
  while (reply.status === 'secret-needed') {
    const label = reply.secretStep.request.label;
    labels.push(label);
    const file = deliverSecret(dir, values[label]);
    reply = body(await session.call('fundkit_secret_submit', { stepId: reply.secretStep.stepId, file }));
    assert.equal(fs.existsSync(file), false);
  }
  assert.deepEqual(labels, Object.keys(values));
  assert.equal(reply.status, 'ready');
  assert.deepEqual(reply.connected, ['binance', 'bybit']);
  assert.deepEqual(reply.resume, RESUME);
  for (const message of session.messages) {
    for (const value of Object.values(values)) assert.ok(!message.includes(value));
  }
  assert.deepEqual(await session.app.credentials.keysFor('bybit'), {
    apiKey: FAKE_KEYS.BYBIT_APIKEY,
    secret: FAKE_KEYS.BYBIT_SECRET,
    source: 'manual',
  });
});

test('manual entry refuses seed phrases and private keys as exchange keys', async (t) => {
  const session = await connect({ env: {} });
  t.after(() => session.close());
  const dir = privateDir();
  const words = (count) =>
    Array.from({ length: count }, (_, i) => ['abandon', 'ability', 'able'][i % 3]).join(' ');
  const hex = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
  let step = body(
    await session.call('fundkit_credentials', { provider: 'manual', exchanges: ['binance'] }),
  ).secretStep;
  for (const bad of [words(12), words(24), `0x${hex}`, hex]) {
    const file = deliverSecret(dir, bad);
    const result = await session.call('fundkit_secret_submit', { stepId: step.stepId, file });
    const answer = body(result);
    assert.equal(result.isError, true);
    assert.equal(answer.error, 'VALUE_REFUSED', bad);
    assert.match(answer.message, /seed phrase|private key/);
    assert.ok(!JSON.stringify(answer).includes(bad));
    // Review round 3, D6: a file whose content is not the card's value is left in place.
    assert.equal(fs.existsSync(file), true);
    assert.match(answer.message, /left in place/);
    fs.unlinkSync(file);
    step = answer.retry;
    assert.equal(step.request.label, 'Binance API key');
  }
});

test('cancel drops the card; a late file for it is deleted unused', async (t) => {
  const session = await connect({ env: {} });
  t.after(() => session.close());
  const step = body(
    await session.call('fundkit_credentials', { provider: 'manual', exchanges: ['bybit'] }),
  ).secretStep;
  const cancelled = body(await session.call('fundkit_secret_cancel', { stepId: step.stepId }));
  assert.equal(cancelled.status, 'cancelled');
  const file = deliverSecret(privateDir(), FAKE_KEYS.BYBIT_APIKEY);
  const late = body(await session.call('fundkit_secret_submit', { stepId: step.stepId, file }));
  assert.equal(late.error, 'STEP_CANCELLED');
  assert.equal(fs.existsSync(file), false);
  assert.equal(await session.app.credentials.keysFor('bybit'), null);
});

test('a file that is not a private host delivery is refused and left in place', async (t) => {
  const session = await connect({ env: {} });
  t.after(() => session.close());
  const step = body(
    await session.call('fundkit_credentials', { provider: 'manual', exchanges: ['bybit'] }),
  ).secretStep;
  const file = deliverSecret(privateDir(), FAKE_KEYS.BYBIT_APIKEY);
  fs.chmodSync(file, 0o644);
  const answer = body(await session.call('fundkit_secret_submit', { stepId: step.stepId, file }));
  assert.equal(answer.error, 'FILE_UNSAFE');
  assert.equal(fs.existsSync(file), true);
  fs.unlinkSync(file);
});
