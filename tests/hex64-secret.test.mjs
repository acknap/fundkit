// Repair after the live check (round 1): Gate API v4 secrets are 64 hex characters (observed
// live), and Bitget's HMAC secret reportedly too. On b301200 every value holding a run of 60 or
// more hex digits was refused as a wallet private key, so `fundkit_credentials {provider:"doppler",
// exchanges:["gate","okx"]}` answered DOPPLER_VALUE_REFUSED for GATE_SECRET and Gate could never
// connect, by Doppler or manually.
//
// Decision (lead): a value that is exactly 64 hex characters, and nothing else, is refused only
// when it derives the hot wallet's address as a secp256k1 private key. The hot wallet's address
// is the one the signer reports; the intake gets it as public data. Without it, such a value is
// refused as before (fail closed). Every other wallet-secret check is unchanged.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { privateKeyToAddress } from 'viem/accounts';
import { CredentialSession } from '../src/credentials/session.mjs';
import { fieldBytesProblem, walletSecretProblem } from '../src/credentials/fields.mjs';
import { intakeDoppler, intakeSecretFile } from '../src/credentials/intake.mjs';
import { runIntake } from '../src/credentials/intake-client.mjs';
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

const BARE = TEST_KEY.slice(2).toLowerCase();
/** The hot-wallet key as a bare 64-hex value, in both letter cases. */
const WALLET_KEYS = { 'lower case': BARE, 'upper case': BARE.toUpperCase() };
/** secp256k1's group order: 0 and anything from here up is not a private key. */
const ORDER = 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141';
const MNEMONIC = 'test test test test test test test test test test test junk';
const bytes = (value) => Buffer.from(value, 'utf8');

/** A random Gate-shaped secret: 64 hex characters that are not the test wallet's key. */
function gateSecret({ upper = false } = {}) {
  const value = crypto.randomBytes(32).toString('hex');
  assert.notEqual(value, BARE);
  return upper ? value.toUpperCase() : value;
}

/** Still refused with the hot wallet's address known: not exactly 64 hex characters. */
const STILL_REFUSED = {
  '0x and 64 hex digits': TEST_KEY,
  '0x and a random 64-hex value': `0x${gateSecret()}`,
  '63 hex digits': gateSecret().slice(0, 63),
  '65 hex digits': `${gateSecret()}a`,
  '128 hex digits': `${gateSecret()}${gateSecret()}`,
  '64 hex digits in double quotes': `"${gateSecret()}"`,
  '64 hex digits in single quotes': `'${gateSecret()}'`,
  '64 hex digits with text around': `secret ${gateSecret()} here`,
  '64 hex digits with a trailing comma': `${gateSecret()},`,
  '64 hex digits after a label': `GATE_SECRET=${gateSecret()}`,
  'the wallet key in double quotes': `"${BARE}"`,
  'seed phrase': MNEMONIC,
};

function assertNoKey(text, where) {
  const lower = String(text).toLowerCase();
  for (let i = 0; i + 8 <= BARE.length; i += 1) {
    assert.ok(!lower.includes(BARE.slice(i, i + 8)), `a fragment of the wallet key in ${where}`);
  }
}

test('walletSecretProblem: an exactly-64-hex value is refused only when it derives the hot wallet address', () => {
  // The test key's address, as viem derives it, is the hot wallet of these checks.
  assert.equal(privateKeyToAddress(TEST_KEY), TEST_KEY_ADDRESS);
  for (const hotWallet of [
    TEST_KEY_ADDRESS,
    TEST_KEY_ADDRESS.toLowerCase(),
    TEST_KEY_ADDRESS.toUpperCase().replace('0X', '0x'),
  ]) {
    for (const [name, value] of Object.entries(WALLET_KEYS)) {
      assert.match(walletSecretProblem(bytes(value), { hotWallet }), /wallet private key/, name);
      for (const field of ['apiKey', 'secret', 'password']) {
        assert.match(
          fieldBytesProblem(field, bytes(value), { hotWallet }),
          /wallet private key/,
          `${field} ${name}`,
        );
      }
    }
    for (let i = 0; i < 20; i += 1) {
      const value = gateSecret({ upper: i % 2 === 1 });
      assert.equal(walletSecretProblem(bytes(value), { hotWallet }), null, value);
      for (const field of ['apiKey', 'secret', 'password']) {
        assert.equal(fieldBytesProblem(field, bytes(value), { hotWallet }), null, `${field} ${value}`);
      }
    }
  }
  // Another wallet's key is not the hot wallet's: accepted (it is not this wallet's secret).
  const other = gateSecret();
  assert.equal(walletSecretProblem(bytes(other), { hotWallet: TEST_KEY_ADDRESS }), null);
  assert.match(
    walletSecretProblem(bytes(other), { hotWallet: privateKeyToAddress(`0x${other}`) }),
    /wallet private key/,
  );
  // Not a valid secp256k1 key (0, the group order, anything above): cannot be a wallet key.
  for (const value of ['0'.repeat(64), ORDER, `${ORDER.slice(0, 63)}2`, 'f'.repeat(64)]) {
    assert.equal(walletSecretProblem(bytes(value), { hotWallet: TEST_KEY_ADDRESS }), null, value);
  }
  // The largest valid key (order - 1) is a key: refused when it is the hot wallet's.
  const largest = `${ORDER.slice(0, 63)}0`;
  assert.match(
    walletSecretProblem(bytes(largest), { hotWallet: privateKeyToAddress(`0x${largest}`) }),
    /wallet private key/,
  );
});

test('walletSecretProblem: without a usable hot wallet address an exactly-64-hex value is refused (fail closed)', () => {
  for (const options of [
    undefined,
    {},
    { hotWallet: null },
    { hotWallet: '' },
    { hotWallet: 'f39fd6e51aad88f6f4ce6ab8827279cfffb92266' },
    { hotWallet: '0x1234' },
    { hotWallet: 42 },
  ]) {
    for (const value of [gateSecret(), gateSecret({ upper: true }), BARE]) {
      assert.match(walletSecretProblem(bytes(value), options), /wallet private key/, JSON.stringify(options));
      assert.match(fieldBytesProblem('secret', bytes(value), options), /wallet private key/);
    }
  }
});

test('walletSecretProblem: every other wallet-key shape is still refused with the hot wallet address known', () => {
  for (const [name, value] of Object.entries(STILL_REFUSED)) {
    assert.ok(walletSecretProblem(bytes(value), { hotWallet: TEST_KEY_ADDRESS }), name);
    assert.ok(fieldBytesProblem('secret', bytes(value), { hotWallet: TEST_KEY_ADDRESS }), name);
  }
});

test('intake: a card gets the hot wallet address; a Gate-shaped secret is accepted, the wallet key refused, nothing without the address', () => {
  const card = (value, hotWallet, field = 'secret') => {
    const file = deliverSecret(privateDir(), value);
    const answer = intakeSecretFile({ file, card: 'field', field, notBefore: 0, hotWallet });
    return { answer, left: fs.existsSync(file), file };
  };
  const secret = gateSecret();
  const accepted = card(secret, TEST_KEY_ADDRESS);
  assert.deepEqual(accepted.answer, { ok: true, value: secret });
  assert.equal(accepted.left, false);
  for (const field of ['apiKey', 'secret', 'password']) {
    for (const value of Object.values(WALLET_KEYS)) {
      const refused = card(value, TEST_KEY_ADDRESS, field);
      assert.equal(refused.answer.code, 'VALUE_REFUSED');
      assert.match(refused.answer.problem, /wallet private key/);
      assert.equal(refused.left, true);
      assertNoKey(JSON.stringify(refused.answer), 'the answer');
      fs.rmSync(refused.file);
    }
  }
  for (const hotWallet of [undefined, null, 'not an address']) {
    const closed = card(gateSecret(), hotWallet);
    assert.equal(closed.answer.code, 'VALUE_REFUSED', String(hotWallet));
    assert.equal(closed.left, true);
    fs.rmSync(closed.file);
  }
  // The token card's checks are unchanged: a 64-hex value is no token, and is refused as a key.
  const token = deliverSecret(privateDir(), gateSecret());
  const tokenAnswer = intakeSecretFile({
    file: token,
    card: 'token',
    notBefore: 0,
    hotWallet: TEST_KEY_ADDRESS,
  });
  assert.equal(tokenAnswer.code, 'TOKEN_FORMAT');
  assert.match(tokenAnswer.problem, /wallet private key/);
  fs.rmSync(token);
});

/** A fake Doppler with `secrets` and a session whose signer reports the test wallet's address. */
async function dopplerWorld(t, secrets, { signer = true } = {}) {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets: { ...FAKE_KEYS, ...secrets } });
  t.after(() => doppler.close());
  const requests = [];
  const order = [];
  const intake = (request) => {
    requests.push(structuredClone(request));
    if (request.kind === 'doppler') order.push('doppler');
    return runIntake(request);
  };
  const credentials = new CredentialSession({
    env: { FUNDKIT_DOPPLER_API: doppler.url },
    startSigner: signer
      ? async (given) => {
          assert.equal(given, token);
          order.push('signer');
          return { address: TEST_KEY_ADDRESS, close() {} };
        }
      : null,
    intake,
    dopplerIntake: intake,
  });
  t.after(() => credentials.close());
  const connectDoppler = async (exchanges) => {
    const started = await credentials.start({ provider: 'doppler', exchanges });
    return credentials.submit({
      stepId: started.secretStep.stepId,
      file: deliverSecret(privateDir(), token),
    });
  };
  return { doppler, credentials, connectDoppler, requests, order, token };
}

test('Doppler: 64-hex GATE_SECRET, BITGET_SECRET and OKX_PASSWORD are accepted on connect and on a later reload', async (t) => {
  const values = {
    GATE_SECRET: gateSecret(),
    BITGET_SECRET: gateSecret({ upper: true }),
    OKX_PASSWORD: gateSecret(),
  };
  const w = await dopplerWorld(t, values);
  const ready = await w.connectDoppler(['gate', 'okx']);
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  assert.equal(ready.hotWallet, TEST_KEY_ADDRESS);
  // The signer's address is known before the exchange credentials are checked.
  assert.deepEqual(w.order, ['signer', 'doppler']);
  assert.deepEqual(await w.credentials.keysFor('gate'), {
    apiKey: FAKE_KEYS.GATE_APIKEY,
    secret: values.GATE_SECRET,
    source: 'doppler',
  });
  assert.equal((await w.credentials.keysFor('okx')).password, values.OKX_PASSWORD);
  // A later read (another exchange, after connecting).
  assert.equal((await w.credentials.keysFor('bitget')).secret, values.BITGET_SECRET);
  const dopplerRequests = w.requests.filter((request) => request.kind === 'doppler');
  assert.equal(dopplerRequests.length, 2);
  for (const request of dopplerRequests) assert.equal(request.hotWallet, TEST_KEY_ADDRESS);
});

test('Doppler: the wallet key as bare 64 hex (either case) in GATE_SECRET, BINANCE_APIKEY or a _PASSWORD is refused, named, never its value', async (t) => {
  for (const [name, exchange] of [
    ['GATE_SECRET', 'gate'],
    ['BINANCE_APIKEY', 'binance'],
    ['OKX_PASSWORD', 'okx'],
    ['BITGET_PASSWORD', 'bitget'],
  ]) {
    for (const [letterCase, value] of Object.entries(WALLET_KEYS)) {
      const what = `${name}, ${letterCase}`;
      // On connect.
      const w = await dopplerWorld(t, { [name]: value });
      const refused = await w.connectDoppler([exchange]);
      assert.equal(refused.error, 'DOPPLER_VALUE_REFUSED', what);
      assert.match(refused.message, new RegExp(`${name} was refused`), what);
      assert.match(refused.message, /wallet private key/, what);
      assertNoKey(JSON.stringify(refused), `the answer (${what})`);
      assert.equal(w.credentials.hasDoppler(), false);
      assert.equal(w.credentials.signer(), null, 'the signer started for the check is not kept');
      // On a later reload.
      const ready = await w.connectDoppler(['bybit']);
      assert.equal(ready.status, 'ready', JSON.stringify(ready));
      assert.equal(await w.credentials.keysFor(exchange), null, what);
      assert.match(w.credentials.lastProblem, new RegExp(`${name} was refused`), what);
      assertNoKey(w.credentials.lastProblem, `lastProblem (${what})`);
      assertNoKey(w.credentials.values().join('\n'), `the session (${what})`);
    }
  }
});

test('Doppler fail closed: without the signer address a 64-hex GATE_SECRET is refused', async (t) => {
  const w = await dopplerWorld(t, { GATE_SECRET: gateSecret() }, { signer: false });
  const refused = await w.connectDoppler(['gate']);
  assert.equal(refused.error, 'DOPPLER_VALUE_REFUSED', JSON.stringify(refused));
  assert.match(refused.message, /GATE_SECRET was refused/);
  assert.equal(w.requests.at(-1).hotWallet, null);
});

test('Doppler: a signer that fails to start gives no address; nothing is read or connected', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets: { ...FAKE_KEYS, GATE_SECRET: gateSecret() } });
  t.after(() => doppler.close());
  const requests = [];
  const credentials = new CredentialSession({
    env: { FUNDKIT_DOPPLER_API: doppler.url },
    startSigner: async () => {
      throw Object.assign(new Error('WALLET_PRIVATE_KEY in Doppler is not a valid 32-byte hex private key'), {
        code: 'KEY_MALFORMED',
      });
    },
    dopplerIntake: (request) => {
      requests.push(request);
      return runIntake(request);
    },
  });
  t.after(() => credentials.close());
  const started = await credentials.start({ provider: 'doppler', exchanges: ['gate'] });
  const answer = await credentials.submit({
    stepId: started.secretStep.stepId,
    file: deliverSecret(privateDir(), token),
  });
  assert.equal(answer.error, 'KEY_MALFORMED', JSON.stringify(answer));
  assert.equal(credentials.hasDoppler(), false);
  assert.deepEqual(requests, [], 'no exchange credentials are read without the signer');
});

test('Doppler with the real signer and WALLET_EVM_ADDRESS set to another address: the key it loaded stays refused', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: {
      ...FAKE_KEYS,
      GATE_SECRET: BARE,
      WALLET_PRIVATE_KEY: TEST_KEY,
      WALLET_EVM_ADDRESS: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
    },
  });
  const session = await connect({ env: { PATH: process.env.PATH, FUNDKIT_DOPPLER_API: doppler.url } });
  t.after(async () => {
    await session.close();
    await doppler.close();
  });
  const started = body(
    await session.call('fundkit_credentials', { provider: 'doppler', exchanges: ['gate'] }),
  );
  const refused = body(
    await session.call('fundkit_secret_submit', {
      stepId: started.secretStep.stepId,
      file: deliverSecret(privateDir(), token),
    }),
  );
  assert.equal(refused.error, 'DOPPLER_VALUE_REFUSED', JSON.stringify(refused));
  assert.match(refused.message, /GATE_SECRET was refused/);
  assertNoKey(JSON.stringify(refused), 'the answer');
});

test('Doppler over MCP with the real signer: GATE_SECRET of 64 hex connects; the wallet key there is refused', async (t) => {
  const token = testToken();
  const secret = gateSecret();
  const doppler = await startFakeDoppler({
    token,
    secrets: { ...FAKE_KEYS, GATE_SECRET: secret, WALLET_PRIVATE_KEY: TEST_KEY },
  });
  const logs = [];
  const session = await connect({
    env: { PATH: process.env.PATH, FUNDKIT_DOPPLER_API: doppler.url },
    write: (line) => logs.push(line),
  });
  t.after(async () => {
    await session.close();
    await doppler.close();
  });
  const connectOnce = async (exchanges) => {
    const started = body(await session.call('fundkit_credentials', { provider: 'doppler', exchanges }));
    return body(
      await session.call('fundkit_secret_submit', {
        stepId: started.secretStep.stepId,
        file: deliverSecret(privateDir(), token),
      }),
    );
  };
  doppler.secrets.GATE_SECRET = BARE.toUpperCase();
  const refused = await connectOnce(['gate', 'okx']);
  assert.equal(refused.error, 'DOPPLER_VALUE_REFUSED', JSON.stringify(refused));
  assert.match(refused.message, /GATE_SECRET was refused/);
  assert.equal(session.app.credentials.signer(), null);
  doppler.secrets.GATE_SECRET = secret;
  const ready = await connectOnce(['gate', 'okx']);
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  assert.equal(ready.hotWallet, TEST_KEY_ADDRESS);
  assert.equal((await session.app.credentials.keysFor('gate')).secret, secret);
  assert.ok((await session.app.credentials.keysFor('okx')).password);
  for (const text of [...session.messages, ...logs]) assertNoKey(text, 'an MCP message or log line');
});

/** Manual cards for `exchange`, fed `values` in order; returns the last answer. */
async function manualEntry(credentials, exchange, values) {
  let reply = await credentials.start({ provider: 'manual', exchanges: [exchange] });
  const files = [];
  for (const value of values) {
    const step = reply.secretStep ?? reply.retry;
    const file = deliverSecret(privateDir(), value);
    files.push(file);
    reply = await credentials.submit({ stepId: step.stepId, file });
  }
  return { reply, files };
}

test('manual cards: a 64-hex Gate secret is accepted through the intake once the signer address is known; the wallet key is refused', async (t) => {
  const w = await dopplerWorld(t, {});
  assert.equal((await w.connectDoppler(['binance'])).status, 'ready');
  const secret = gateSecret({ upper: true });
  const { reply, files } = await manualEntry(w.credentials, 'gate', [FAKE_KEYS.GATE_APIKEY, secret]);
  assert.equal(reply.status, 'ready', JSON.stringify(reply));
  assert.deepEqual(await w.credentials.keysFor('gate'), {
    apiKey: FAKE_KEYS.GATE_APIKEY,
    secret,
    source: 'manual',
  });
  for (const file of files) assert.equal(fs.existsSync(file), false);
  const cards = w.requests.filter((request) => request.card === 'field');
  assert.equal(cards.length, 2);
  for (const request of cards) assert.equal(request.hotWallet, TEST_KEY_ADDRESS);
  // A passphrase of 64 hex (OKX) too.
  const passphrase = gateSecret();
  const okx = await manualEntry(w.credentials, 'okx', [
    FAKE_KEYS.OKX_APIKEY,
    FAKE_KEYS.OKX_SECRET,
    passphrase,
  ]);
  assert.equal(okx.reply.status, 'ready', JSON.stringify(okx.reply));
  assert.equal((await w.credentials.keysFor('okx')).password, passphrase);

  // The wallet key, either case, in any field: refused, the file left in place, nothing kept.
  for (const [exchange, values] of [
    ['bitget', [null, FAKE_KEYS.BITGET_SECRET, FAKE_KEYS.BITGET_PASSWORD]],
    ['bitget', [FAKE_KEYS.BITGET_APIKEY, null, FAKE_KEYS.BITGET_PASSWORD]],
    ['bitget', [FAKE_KEYS.BITGET_APIKEY, FAKE_KEYS.BITGET_SECRET, null]],
  ]) {
    for (const value of Object.values(WALLET_KEYS)) {
      const at = values.indexOf(null);
      const entry = await manualEntry(
        w.credentials,
        exchange,
        values.slice(0, at + 1).map((given) => given ?? value),
      );
      assert.equal(entry.reply.error, 'VALUE_REFUSED', JSON.stringify(entry.reply));
      assert.match(entry.reply.message, /wallet private key/);
      assert.match(entry.reply.message, /left in place/);
      assert.equal(fs.existsSync(entry.files.at(-1)), true);
      assertNoKey(JSON.stringify(entry.reply), 'the answer');
      fs.rmSync(entry.files.at(-1));
      w.credentials.cancel({ stepId: entry.reply.retry.stepId });
    }
  }
  assert.equal((await w.credentials.keysFor('bitget')).source, 'doppler', 'no manual Bitget entry was kept');
  assertNoKey(w.credentials.values().join('\n'), 'the session');
});

test('manual cards: a stopped signer is started again for its address before the card is checked', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets: FAKE_KEYS });
  t.after(() => doppler.close());
  let starts = 0;
  const exits = [];
  const credentials = new CredentialSession({
    env: { FUNDKIT_DOPPLER_API: doppler.url },
    startSigner: async () => {
      starts += 1;
      return {
        address: TEST_KEY_ADDRESS,
        onExit: (handler) => exits.push(handler),
        close() {
          for (const handler of exits.splice(0)) handler(0);
        },
      };
    },
  });
  t.after(() => credentials.close());
  const started = await credentials.start({ provider: 'doppler', exchanges: ['binance'] });
  const ready = await credentials.submit({
    stepId: started.secretStep.stepId,
    file: deliverSecret(privateDir(), token),
  });
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  credentials.signer().close();
  assert.equal(credentials.signer(), null);
  const secret = gateSecret();
  const { reply } = await manualEntry(credentials, 'gate', [FAKE_KEYS.GATE_APIKEY, secret]);
  assert.equal(reply.status, 'ready', JSON.stringify(reply));
  assert.equal(starts, 2);
  assert.equal((await credentials.keysFor('gate')).secret, secret);
});

test('manual cards fail closed: with no Doppler session (no signer address) a 64-hex value is refused', async (t) => {
  const requests = [];
  const credentials = new CredentialSession({
    env: {},
    startSigner: null,
    intake: (request) => {
      requests.push(request);
      return runIntake(request);
    },
  });
  t.after(() => credentials.close());
  const { reply, files } = await manualEntry(credentials, 'gate', [FAKE_KEYS.GATE_APIKEY, gateSecret()]);
  t.after(() => files.forEach((file) => fs.rmSync(file, { force: true })));
  assert.equal(reply.error, 'VALUE_REFUSED', JSON.stringify(reply));
  assert.match(reply.message, /wallet private key/);
  assert.equal(fs.existsSync(files.at(-1)), true);
  assert.equal(requests.at(-1).hotWallet, null);
  assert.equal(await credentials.keysFor('gate'), null);
});

test('intakeDoppler: the address decides only exactly-64-hex values; other shapes stay refused', async () => {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets: FAKE_KEYS });
  try {
    const read = (value, hotWallet) => {
      doppler.secrets.GATE_SECRET = value;
      return intakeDoppler({
        kind: 'doppler',
        token,
        api: doppler.url,
        names: ['GATE_APIKEY', 'GATE_SECRET'],
        hotWallet,
      });
    };
    const secret = gateSecret();
    assert.deepEqual(await read(secret, TEST_KEY_ADDRESS), {
      ok: true,
      values: { GATE_APIKEY: FAKE_KEYS.GATE_APIKEY, GATE_SECRET: secret },
    });
    assert.equal((await read(secret, null)).code, 'DOPPLER_VALUE_REFUSED');
    assert.equal((await read(secret)).code, 'DOPPLER_VALUE_REFUSED');
    assert.equal((await read(BARE, TEST_KEY_ADDRESS)).code, 'DOPPLER_VALUE_REFUSED');
    for (const [name, value] of Object.entries(STILL_REFUSED)) {
      const answer = await read(value, TEST_KEY_ADDRESS);
      assert.equal(answer.code, 'DOPPLER_VALUE_REFUSED', name);
      assertNoKey(JSON.stringify(answer), name);
    }
  } finally {
    await doppler.close();
  }
});
