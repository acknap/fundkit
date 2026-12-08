// Review finding 4: a wallet secret submitted into a private card is refused on the raw bytes,
// never decoded into a JS string, and the buffer that held it is zeroed on every path. Since
// review round 3 (D5) that code runs in the intake process; here it runs in-process
// (intakeSecretFile), so the test can watch the buffer. tests/intake.test.mjs covers the boundary.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CredentialSession } from '../src/credentials/session.mjs';
import { intakeSecretFile } from '../src/credentials/intake.mjs';
import { deliverSecret, FAKE_KEYS, privateDir, testToken } from './helpers.mjs';

const HEX = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const WORDS = Array.from({ length: 12 }, (_, i) => ['abandon', 'ability', 'able'][i % 3]).join(' ');
const PEM =
  '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIKwJdL7DmhfjZuSmtNI4/5RLrLR4y+1e/K54TXv0/y+AoAoGCCqGSM49\n-----END EC PRIVATE KEY-----';
const XPRV = `xprv${'9s21ZrQH143K'.repeat(9)}`;
const DECODERS = [
  'toString',
  'utf8Slice',
  'latin1Slice',
  'asciiSlice',
  'ucs2Slice',
  'base64Slice',
  'hexSlice',
  'toJSON',
];

/** Count every decode of a Buffer whose bytes are `value` (or `value` without its line breaks). */
function watchDecodes(t, values) {
  const targets = values.map((value) => Buffer.from(value.trim()));
  const counter = { decodes: 0 };
  for (const name of DECODERS) {
    const original = Buffer.prototype[name];
    Buffer.prototype[name] = function decode(...args) {
      if (targets.some((target) => this.length === target.length && Buffer.compare(this, target) === 0)) {
        counter.decodes += 1;
      }
      return original.apply(this, args);
    };
    t.after(() => {
      Buffer.prototype[name] = original;
    });
  }
  return counter;
}

/** A session whose file reads are recorded, so the test can inspect the buffer afterwards. */
function session(t, options = {}) {
  const read = [];
  const credentials = new CredentialSession({
    env: {},
    startSigner: null,
    intake: async (request) => intakeSecretFile(request, { observe: (buffer) => read.push(buffer) }),
    ...options,
  });
  t.after(() => credentials.close());
  return { credentials, read };
}

const zeroed = (buffer) => buffer.length > 0 && buffer.every((byte) => byte === 0);

test('manual card: a wallet secret is refused on the raw bytes, never decoded, and its buffer zeroed', async (t) => {
  const bad = [`0x${HEX}`, HEX, HEX.toUpperCase(), WORDS, WORDS.toUpperCase(), PEM, XPRV];
  const counter = watchDecodes(t, bad);
  const { credentials, read } = session(t);
  let step = (await credentials.start({ provider: 'manual', exchanges: ['binance'] })).secretStep;
  for (const value of bad) {
    const answer = await credentials.submit({
      stepId: step.stepId,
      file: deliverSecret(privateDir(), value),
    });
    assert.equal(answer.error, 'VALUE_REFUSED', value);
    assert.match(answer.message, /seed phrase|private key/);
    assert.ok(!JSON.stringify(answer).includes(value.trim().slice(0, 20)));
    step = answer.retry;
  }
  assert.equal(counter.decodes, 0, 'a refused wallet secret was decoded into a string');
  assert.equal(read.length, bad.length);
  for (const buffer of read) assert.ok(zeroed(buffer), 'the refused buffer is zeroed');
});

test('token card: a wallet key or a non-token is refused on the raw bytes, never decoded, and zeroed', async (t) => {
  const bad = [`0x${HEX}`, HEX, 'not a token at all', WORDS];
  const counter = watchDecodes(t, bad);
  const { credentials, read } = session(t);
  for (const value of bad) {
    const started = await credentials.start({ provider: 'doppler', exchanges: ['binance'] });
    const answer = await credentials.submit({
      stepId: started.secretStep.stepId,
      file: deliverSecret(privateDir(), value),
    });
    assert.equal(answer.error, 'TOKEN_FORMAT', value);
    assert.ok(!JSON.stringify(answer).includes(value.trim().slice(0, 20)));
  }
  assert.equal(counter.decodes, 0, 'a refused value was decoded into a string');
  for (const buffer of read) assert.ok(zeroed(buffer), 'the refused buffer is zeroed');
});

test('accepted values and expired cards: the buffer read is zeroed too', async (t) => {
  const { credentials, read } = session(t);
  let reply = await credentials.start({ provider: 'manual', exchanges: ['binance'] });
  for (const value of [FAKE_KEYS.BINANCE_APIKEY, FAKE_KEYS.BINANCE_SECRET]) {
    reply = await credentials.submit({
      stepId: reply.secretStep.stepId,
      file: deliverSecret(privateDir(), value),
    });
  }
  assert.equal(reply.status, 'ready');
  assert.deepEqual(await credentials.keysFor('binance'), {
    apiKey: FAKE_KEYS.BINANCE_APIKEY,
    secret: FAKE_KEYS.BINANCE_SECRET,
    source: 'manual',
  });
  const expiring = session(t, { stepTtlMs: 1 });
  const started = await expiring.credentials.start({ provider: 'doppler', exchanges: ['binance'] });
  const file = deliverSecret(privateDir(), testToken());
  await new Promise((resolve) => setTimeout(resolve, 5));
  // The step expired; its timer retired it, so the late file is deleted unused.
  const late = await expiring.credentials.submit({ stepId: started.secretStep.stepId, file });
  assert.equal(late.error, 'STEP_EXPIRED');
  for (const buffer of [...read, ...expiring.read]) assert.ok(zeroed(buffer), 'zeroed after use');
});

test('isServiceTokenBytes agrees with SERVICE_TOKEN_PATTERN', async () => {
  const { isServiceTokenBytes } = await import('../src/credentials/fields.mjs');
  const { SERVICE_TOKEN_PATTERN } = await import('../src/credentials/doppler.mjs');
  const a40 = 'A'.repeat(40);
  const samples = [
    testToken(),
    testToken(),
    `dp.st.${a40}`,
    `dp.st.${'b'.repeat(44)}`,
    `dp.st.${'b'.repeat(45)}`,
    `dp.st.${'b'.repeat(39)}`,
    `dp.st.prd_x-1.${a40}`,
    `dp.st.x.${a40}`,
    `dp.st.${'n'.repeat(35)}.${a40}`,
    `dp.st.${'n'.repeat(36)}.${a40}`,
    `dp.st.Dev.${a40}`,
    `dp.st.dev.${a40}!`,
    `dp.ct.${a40}`,
    `dp.st.a.b.${a40}`,
    '',
    `0x${HEX}`,
  ];
  for (const sample of samples) {
    assert.equal(isServiceTokenBytes(Buffer.from(sample)), SERVICE_TOKEN_PATTERN.test(sample), sample);
  }
});
