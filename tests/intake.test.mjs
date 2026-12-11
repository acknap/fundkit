// Review round 3, D5 and D6: a private card's file is read and checked in a separate short-lived
// OS process (the intake), never in the MCP process. A value of the wrong format on either card
// (here values that hold the wallet key, which fundkit does not look for since the follow-ups'
// decision 18, but which are not one word) is read and refused there; the MCP process never opens
// the file and never receives any of its bytes, only a refusal code. A file whose content is not the
// card's value is left in place. On 7fdef90 the MCP process opened and read the file itself, and
// deleted it before checking it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CredentialSession } from '../src/credentials/session.mjs';
import { deliverSecret, FAKE_KEYS, pastTokenCard, privateDir, TEST_KEY, testToken } from './helpers.mjs';

const BARE = TEST_KEY.slice(2).toLowerCase();
const WORDS = Array.from({ length: 12 }, (_, i) => ['abandon', 'ability', 'able'][i % 3]).join(' ');

/** Record every path this process opens for reading or reads through node:fs (writes are not reads). */
function watchFileReads(t) {
  const opened = [];
  const forReading = (flags) =>
    flags === undefined ||
    flags === 'r' ||
    (typeof flags === 'number' && (flags & 3) !== fs.constants.O_WRONLY);
  for (const name of ['openSync', 'open']) {
    const original = fs[name];
    fs[name] = function watched(target, flags, ...rest) {
      if (forReading(flags)) opened.push(String(target));
      return original.call(this, target, flags, ...rest);
    };
    t.after(() => {
      fs[name] = original;
    });
  }
  for (const name of ['readFileSync', 'readFile', 'createReadStream']) {
    const original = fs[name];
    fs[name] = function watched(target, ...rest) {
      opened.push(String(target));
      return original.call(this, target, ...rest);
    };
    t.after(() => {
      fs[name] = original;
    });
  }
  return opened;
}

/** Windows of 8 characters of the key's hex: none may appear in what the MCP process receives. */
function keyWindows() {
  const windows = new Set();
  for (let i = 0; i + 8 <= BARE.length; i += 1) windows.add(BARE.slice(i, i + 8));
  return windows;
}

/** A token of the right shape for the token card before manual entry (decision 6); read nowhere. */
const TOKEN = testToken();

async function walletKeyOnBothCards(credentials) {
  const files = [];
  const answers = [];
  for (const value of [TEST_KEY, BARE, WORDS]) {
    const started = await credentials.start({ provider: 'doppler', exchanges: ['binance'] });
    const file = deliverSecret(privateDir(), value);
    files.push({ file, value });
    const answer = await credentials.submit({ stepId: started.secretStep.stepId, file });
    assert.equal(answer.error, 'TOKEN_FORMAT', JSON.stringify(answer));
    answers.push(answer);
  }
  const submit = (stepId, file) => credentials.submit({ stepId, file });
  const started = await credentials.start({ provider: 'manual', exchanges: ['binance'] });
  let step = (await pastTokenCard(started, submit, TOKEN)).secretStep;
  for (const value of [`key ${TEST_KEY}`, `${BARE}\t${BARE}`, WORDS]) {
    const file = deliverSecret(privateDir(), value);
    files.push({ file, value });
    const answer = await credentials.submit({ stepId: step.stepId, file });
    assert.equal(answer.error, 'VALUE_REFUSED', JSON.stringify(answer));
    assert.match(answer.message, /one word/);
    answers.push(answer);
    step = answer.retry;
  }
  return { files, answers };
}

function cleanUp(files) {
  for (const { file } of files) fs.rmSync(file, { force: true });
}

test('intake boundary: the MCP process never opens a card file; a refused value is refused in the intake process', async (t) => {
  const opened = watchFileReads(t);
  const credentials = new CredentialSession({ env: {}, startSigner: null });
  t.after(() => credentials.close());
  const { files, answers } = await walletKeyOnBothCards(credentials);
  t.after(() => cleanUp(files));
  for (const { file } of files) {
    assert.ok(!opened.includes(file), `the MCP process opened ${file}`);
  }
  for (const answer of answers) {
    const text = JSON.stringify(answer).toLowerCase();
    for (const window of keyWindows()) assert.ok(!text.includes(window), 'a key fragment in an answer');
  }
  // An accepted value is read in the intake process too, and only then reaches this process.
  let reply = await credentials.start({ provider: 'manual', exchanges: ['bybit'] });
  for (const value of [FAKE_KEYS.BYBIT_APIKEY, FAKE_KEYS.BYBIT_SECRET]) {
    const file = deliverSecret(privateDir(), value);
    reply = await credentials.submit({ stepId: reply.secretStep.stepId, file });
    assert.ok(!opened.includes(file), `the MCP process opened ${file}`);
    assert.equal(fs.existsSync(file), false, 'an accepted value is deleted');
  }
  assert.equal(reply.status, 'ready', JSON.stringify(reply));
  assert.deepEqual(await credentials.keysFor('bybit'), {
    apiKey: FAKE_KEYS.BYBIT_APIKEY,
    secret: FAKE_KEYS.BYBIT_SECRET,
    source: 'manual',
  });
});

test('intake boundary: what the MCP process receives over the intake channel never carries the key or its bytes', async (t) => {
  const { runIntake } = await import('../src/credentials/intake-client.mjs');
  const received = [];
  const pids = [];
  const credentials = new CredentialSession({
    env: {},
    startSigner: null,
    intake: (request) =>
      runIntake(request, {
        onData: (chunk) => received.push(Buffer.from(chunk)),
        onSpawn: (pid) => pids.push(pid),
      }),
  });
  t.after(() => credentials.close());
  const { files } = await walletKeyOnBothCards(credentials);
  t.after(() => cleanUp(files));
  // One intake process per submission: the refused files and the token card before manual entry.
  assert.equal(pids.length, files.length + 1, 'one intake process per submission');
  assert.ok(pids.every((pid) => Number.isInteger(pid) && pid !== process.pid));
  assert.ok(received.length >= files.length, 'every intake answered');
  const all = Buffer.concat(received);
  const text = all.toString('latin1').toLowerCase();
  assert.ok(!text.includes(BARE), 'the key hex reached the MCP process');
  for (const window of keyWindows()) assert.ok(!text.includes(window), `key fragment ${window} received`);
  assert.ok(!text.includes(WORDS.slice(0, 20)), 'the seed phrase reached the MCP process');
  const keyBytes = Buffer.from(TEST_KEY.slice(2), 'hex');
  for (let i = 0; i + 4 <= keyBytes.length; i += 1) {
    assert.equal(all.indexOf(keyBytes.subarray(i, i + 4)), -1, 'raw key bytes received');
  }
  for (const line of all.toString('utf8').trim().split('\n')) {
    const reply = JSON.parse(line);
    if (reply.ok && reply.value === TOKEN) continue;
    assert.equal(reply.ok, false);
    assert.ok(['VALUE_REFUSED', 'TOKEN_FORMAT'].includes(reply.code), line);
    assert.equal(Object.hasOwn(reply, 'value'), false, line);
  }
});

test('a file whose content is not the card value is left in place, unchanged, and the reply says so (D6)', async (t) => {
  const credentials = new CredentialSession({ env: {}, startSigner: null });
  t.after(() => credentials.close());
  const notes = 'shopping list:\nmilk\nbread';
  const keep = [];
  t.after(() => cleanUp(keep));
  const started = await credentials.start({ provider: 'doppler', exchanges: ['binance'] });
  const file = deliverSecret(privateDir(), notes);
  keep.push({ file });
  const token = await credentials.submit({ stepId: started.secretStep.stepId, file });
  assert.equal(token.error, 'TOKEN_FORMAT', JSON.stringify(token));
  assert.equal(fs.existsSync(file), true);
  assert.match(token.message, /left in place/);
  // A late file for a retired card is deleted only when it holds that card's kind of value.
  const late = await credentials.start({ provider: 'doppler', exchanges: ['bybit'] });
  await credentials.cancel({ stepId: late.secretStep.stepId });
  const unrelated = deliverSecret(privateDir(), notes);
  keep.push({ file: unrelated });
  const lateAnswer = await credentials.submit({ stepId: late.secretStep.stepId, file: unrelated });
  assert.equal(lateAnswer.error, 'STEP_CANCELLED');
  assert.equal(fs.existsSync(unrelated), true);
  const delivered = deliverSecret(privateDir(), testToken());
  const lateToken = await credentials.submit({ stepId: late.secretStep.stepId, file: delivered });
  assert.equal(lateToken.error, 'STEP_CANCELLED');
  assert.equal(fs.existsSync(delivered), false, 'a late token for the card is deleted unused');
  assert.match(lateToken.message, /deleted unused/);
  // Manual cards (after the token card, decision 6).
  const submit = (stepId, delivery) => credentials.submit({ stepId, file: delivery });
  const manual = await credentials.start({ provider: 'manual', exchanges: ['binance'] });
  let step = (await pastTokenCard(manual, submit)).secretStep;
  for (const value of [notes, `key ${TEST_KEY}`, WORDS]) {
    const refusedFile = deliverSecret(privateDir(), value);
    keep.push({ file: refusedFile });
    const answer = await credentials.submit({ stepId: step.stepId, file: refusedFile });
    assert.equal(answer.error, 'VALUE_REFUSED', JSON.stringify(answer));
    assert.equal(fs.existsSync(refusedFile), true, 'the file is left in place');
    assert.equal(fs.readFileSync(refusedFile, 'utf8'), `${value}\n`);
    assert.match(answer.message, /left in place/);
    assert.doesNotMatch(answer.message, /was deleted/);
    step = answer.retry;
  }
});
