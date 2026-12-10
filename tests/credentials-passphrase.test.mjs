// Slice 2, decision 3: OKX, Bitget and KuCoin API keys carry a passphrase (`<EXCHANGE>_PASSWORD`).
// It travels exactly like the key and the secret: from the same Doppler config through the token
// card, or through one more private card in a manual entry; it is kept for the session only, handed
// to ccxt as `password`, and never echoed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dopplerNames, EXCHANGES, exchangeList } from '../src/credentials/exchanges.mjs';
import { fieldBytesProblem } from '../src/credentials/fields.mjs';
import { intakeDoppler } from '../src/credentials/intake.mjs';
import { choiceStep, tokenSecretStep } from '../src/credentials/steps.mjs';
import { ccxtClient } from '../src/venues/index.mjs';
import {
  body,
  connect,
  deliverSecret,
  FAKE_KEYS,
  privateDir,
  startFakeDoppler,
  TEST_KEY,
  testToken,
} from './helpers.mjs';

const ALL = ['binance', 'bybit', 'okx', 'gate', 'bitget', 'kucoin', 'mexc', 'whitebit'];
const WITH_PASSPHRASE = ['okx', 'bitget', 'kucoin'];

test('slice 2: the registry holds all 8 exchanges; OKX, Bitget and KuCoin also need <EXCHANGE>_PASSWORD', () => {
  assert.deepEqual(Object.keys(EXCHANGES), ALL);
  assert.deepEqual(exchangeList(['OKX', 'gate.com', 'Gate', 'WhiteBIT']), ['okx', 'gate', 'whitebit']);
  for (const exchange of ALL) {
    const prefix = exchange.toUpperCase();
    const expected = [`${prefix}_APIKEY`, `${prefix}_SECRET`];
    if (WITH_PASSPHRASE.includes(exchange)) expected.push(`${prefix}_PASSWORD`);
    assert.deepEqual(dopplerNames(exchange), expected);
  }
});

test('slice 2: the Doppler option and the token card name every secret fundkit reads, passphrases included', () => {
  for (const exchanges of [['okx'], ['binance']]) {
    const option = choiceStep({ exchanges }).options[0];
    const card = tokenSecretStep({ id: 'step', expiresAt: Date.now() + 60_000, exchanges });
    for (const name of ALL.flatMap(dopplerNames)) {
      assert.ok(option.description.includes(name), `option names ${name}`);
      assert.ok(card.request.reason.includes(name), `card names ${name}`);
    }
  }
  const manual = choiceStep({ exchanges: ['okx'] }).options[1];
  assert.match(manual.description, /OKX API key, OKX API secret, OKX API passphrase/);
});

test('slice 2: a passphrase that holds a wallet secret is refused like a key or a secret', () => {
  const bytes = (text) => Buffer.from(text, 'utf8');
  assert.match(fieldBytesProblem('password', bytes(TEST_KEY)), /wallet private key/);
  assert.match(fieldBytesProblem('password', bytes(`x=${TEST_KEY.slice(2)}`)), /wallet private key/);
  assert.equal(fieldBytesProblem('password', bytes('Pass-Phrase_1!')), null);
  assert.match(fieldBytesProblem('password', bytes('a b')), /passphrase/);
  assert.match(fieldBytesProblem('password', bytes('')), /empty/);
});

test('slice 2: manual entry asks key, secret, then passphrase for OKX; keysFor carries the password', async (t) => {
  const session = await connect({ env: {} });
  t.after(() => session.close());
  const values = {
    'OKX API key': FAKE_KEYS.OKX_APIKEY,
    'OKX API secret': FAKE_KEYS.OKX_SECRET,
    'OKX API passphrase': FAKE_KEYS.OKX_PASSWORD,
    'Gate API key': FAKE_KEYS.GATE_APIKEY,
    'Gate API secret': FAKE_KEYS.GATE_SECRET,
  };
  let reply = body(
    await session.call('fundkit_credentials', { provider: 'manual', exchanges: ['okx', 'gate'] }),
  );
  const labels = [];
  while (reply.status === 'secret-needed') {
    const { label, reason } = reply.secretStep.request;
    labels.push(label);
    if (label === 'OKX API secret') assert.match(reason, /Next: the OKX API passphrase/);
    if (label === 'OKX API passphrase') assert.match(reply.secretStep.progress, /OKX: 3 of 3/);
    const file = deliverSecret(privateDir(), values[label]);
    reply = body(await session.call('fundkit_secret_submit', { stepId: reply.secretStep.stepId, file }));
    assert.equal(fs.existsSync(file), false);
  }
  assert.deepEqual(labels, Object.keys(values));
  assert.equal(reply.status, 'ready', JSON.stringify(reply));
  assert.deepEqual(await session.app.credentials.keysFor('okx'), {
    apiKey: FAKE_KEYS.OKX_APIKEY,
    secret: FAKE_KEYS.OKX_SECRET,
    password: FAKE_KEYS.OKX_PASSWORD,
    source: 'manual',
  });
  assert.deepEqual(await session.app.credentials.keysFor('gate'), {
    apiKey: FAKE_KEYS.GATE_APIKEY,
    secret: FAKE_KEYS.GATE_SECRET,
    source: 'manual',
  });
  assert.ok(session.app.credentials.values().includes(FAKE_KEYS.OKX_PASSWORD), 'redacted from logs');
  for (const message of session.messages) {
    for (const value of Object.values(values)) assert.ok(!message.includes(value));
  }
});

test('slice 2: a manual passphrase holding the wallet key is refused, the file left in place, nothing kept', async (t) => {
  const session = await connect({ env: {} });
  t.after(() => session.close());
  let reply = body(await session.call('fundkit_credentials', { provider: 'manual', exchanges: ['kucoin'] }));
  for (const value of [FAKE_KEYS.KUCOIN_APIKEY, FAKE_KEYS.KUCOIN_SECRET]) {
    reply = body(
      await session.call('fundkit_secret_submit', {
        stepId: reply.secretStep.stepId,
        file: deliverSecret(privateDir(), value),
      }),
    );
  }
  assert.equal(reply.secretStep.request.label, 'KuCoin API passphrase');
  const file = deliverSecret(privateDir(), TEST_KEY);
  const refused = body(
    await session.call('fundkit_secret_submit', { stepId: reply.secretStep.stepId, file }),
  );
  assert.equal(refused.error, 'VALUE_REFUSED');
  assert.equal(fs.existsSync(file), true);
  assert.equal(await session.app.credentials.keysFor('kucoin'), null);
  assert.ok(!JSON.stringify(refused).includes(TEST_KEY.slice(2)));
});

test('slice 2: Doppler reads OKX_APIKEY, OKX_SECRET and OKX_PASSWORD for an OKX request', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets: FAKE_KEYS });
  const session = await connect({ env: { FUNDKIT_DOPPLER_API: doppler.url }, startSigner: null });
  t.after(async () => {
    await session.close();
    await doppler.close();
  });
  const started = body(
    await session.call('fundkit_credentials', { provider: 'doppler', exchanges: ['okx'] }),
  );
  const ready = body(
    await session.call('fundkit_secret_submit', {
      stepId: started.secretStep.stepId,
      file: deliverSecret(privateDir(), token),
    }),
  );
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  assert.deepEqual(doppler.requests[0].names, ['OKX_APIKEY', 'OKX_SECRET', 'OKX_PASSWORD']);
  assert.deepEqual(await session.app.credentials.keysFor('okx'), {
    apiKey: FAKE_KEYS.OKX_APIKEY,
    secret: FAKE_KEYS.OKX_SECRET,
    password: FAKE_KEYS.OKX_PASSWORD,
    source: 'doppler',
  });
  // A later read for another exchange reads that exchange's names only.
  assert.ok(await session.app.credentials.keysFor('mexc'));
  assert.deepEqual(doppler.requests.at(-1).names, ['MEXC_APIKEY', 'MEXC_SECRET']);
  for (const message of session.messages) assert.ok(!message.includes(FAKE_KEYS.OKX_PASSWORD));
});

test('slice 2: a missing passphrase in Doppler is MISSING_SECRETS naming it; a wallet key there is refused', async () => {
  const token = testToken();
  const missingConfig = { ...FAKE_KEYS };
  delete missingConfig.BITGET_PASSWORD;
  const doppler = await startFakeDoppler({ token, secrets: missingConfig });
  try {
    const names = dopplerNames('bitget');
    const missing = await intakeDoppler({ kind: 'doppler', token, api: doppler.url, names });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'MISSING_SECRETS');
    assert.deepEqual(missing.missing, ['BITGET_PASSWORD']);
    doppler.secrets.BITGET_PASSWORD = TEST_KEY;
    const refused = await intakeDoppler({ kind: 'doppler', token, api: doppler.url, names });
    assert.equal(refused.code, 'DOPPLER_VALUE_REFUSED');
    assert.match(refused.problem, /BITGET_PASSWORD was refused/);
    assert.ok(!JSON.stringify(refused).includes(TEST_KEY.slice(2)));
  } finally {
    await doppler.close();
  }
});

test('slice 2: the ccxt client gets the passphrase as `password`', async () => {
  for (const exchange of WITH_PASSPHRASE) {
    const client = await ccxtClient(exchange, {
      apiKey: 'k'.repeat(16),
      secret: 's'.repeat(16),
      password: 'p'.repeat(12),
    });
    assert.equal(client.password, 'p'.repeat(12), exchange);
    client.checkRequiredCredentials();
  }
});
