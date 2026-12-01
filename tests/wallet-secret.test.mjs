// Review round 4, invariant I4: card input that contains wallet-key material is refused in the
// intake process, whatever wraps it: a run of 60 or more contiguous hex digits (a private key, with
// or without 0x) or 12 or more consecutive alphabetic words (a seed phrase) anywhere in the value.
// Such bytes never reach the MCP process. On 8cc130c a manual exchange-key card refused a wallet
// key only when the whole value was exactly 64 hex digits (optionally 0x): quoted, `NAME=0x…`,
// with a trailing comma and so on it was accepted, returned to the MCP process and used as the API
// key (R1-B1, R2-1).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CredentialSession } from '../src/credentials/session.mjs';
import { fieldBytesProblem, walletSecretProblem } from '../src/credentials/fields.mjs';
import { deliverSecret, FAKE_KEYS, privateDir, TEST_KEY, testToken } from './helpers.mjs';

const BARE = TEST_KEY.slice(2);
/** anvil's well-known test mnemonic (never a real wallet). */
const MNEMONIC = 'test test test test test test test test test test test junk';
const WORDS_24 = Array.from({ length: 24 }, (_, i) => ['abandon', 'ability', 'able', 'about'][i % 4]).join(
  ' ',
);

/** Wallet-key material in the wrappings a person might paste. */
export const WRAPPED_SECRETS = {
  'quoted 0x key': `"${TEST_KEY}"`,
  'single-quoted key': `'${BARE}'`,
  'env assignment': `HOT_WALLET_PRIVATE_KEY=${TEST_KEY}`,
  'export line': `export HOT_WALLET_PRIVATE_KEY="${TEST_KEY}";`,
  'trailing comma': `${TEST_KEY},`,
  'bare key with trailing comma': `${BARE},`,
  'JSON-wrapped key': JSON.stringify({ privateKey: TEST_KEY }),
  'whitespace-wrapped key': `  \t${TEST_KEY}\t  `,
  'newline-wrapped key': `\n\n${TEST_KEY}\n`,
  'mixed-case key': `0x${BARE.slice(0, 32).toUpperCase()}${BARE.slice(32)}`,
  'upper-case 0X key': TEST_KEY.toUpperCase(),
  'key embedded in longer text': `my wallet key is ${TEST_KEY} please keep it safe`,
  'key glued to a label': `key:${BARE}end`,
  'longer hex run': `${BARE}${BARE.slice(0, 10)}`,
  // Repair round 6 (R1-b): a key pasted with a digit or two missing is still a key. On ed50302 63 hex
  // digits passed (the threshold was 64).
  '63 hex digits (a key missing one digit)': BARE.slice(0, 63),
  '0x and 62 hex digits': `0x${BARE.slice(0, 62)}`,
  '60 hex digits in quotes': `"${BARE.slice(4)}"`,
  'quoted seed phrase': `"${MNEMONIC}"`,
  'JSON-wrapped seed phrase': JSON.stringify({ mnemonic: MNEMONIC }),
  'JSON array of words': JSON.stringify(MNEMONIC.split(' ')),
  'comma-separated words': MNEMONIC.split(' ').join(','),
  'newline-separated words': MNEMONIC.split(' ').join('\n'),
  'mixed-case seed phrase': MNEMONIC.split(' ')
    .map((word, i) => (i % 2 ? word.toUpperCase() : word))
    .join(' '),
  '24 words in an env line': `SEED="${WORDS_24}"`,
  'seed phrase embedded in text': `here: ${WORDS_24}. thanks 42`,
};

/** Values the cards must keep accepting. */
const ACCEPTED = {
  'fake Binance key': FAKE_KEYS.BINANCE_APIKEY,
  'fake Bybit secret': FAKE_KEYS.BYBIT_SECRET,
  // The example key and secret of Binance's API docs (64 alphanumerics, not hex).
  'Binance docs example key': 'vmPUZE6mv9SD5VNHk4HlWFsOr6aKE2zvsw0MuIgwCIPy6utIco14y7Ju91duEh8A',
  'Binance docs example secret': 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j',
  'Bybit-shaped key (18 alphanumerics)': 'XXXXXXXXXXXXXXXXXX'.replace(/X/g, (_, i) => 'aB3'[i % 3]),
  'Bybit-shaped secret (36 alphanumerics)': 'q1W2e3R4t5Y6u7I8o9P0a1S2d3F4g5H6j7K8',
  // 59 contiguous hex digits are not refused (the threshold is 60; see src/credentials/fields.mjs).
  '59 hex digits': BARE.slice(0, 59),
};

test('walletSecretProblem: wallet-key material is found anywhere, whatever wraps it; exchange keys and tokens still pass', () => {
  const missed = Object.entries(WRAPPED_SECRETS)
    .filter(([, value]) => walletSecretProblem(Buffer.from(value)) === null)
    .map(([name]) => name);
  assert.deepEqual(missed, [], 'wrappings that were not refused');
  for (const [name, value] of Object.entries(WRAPPED_SECRETS)) {
    assert.ok(fieldBytesProblem('apiKey', Buffer.from(value)), name);
    assert.ok(fieldBytesProblem('secret', Buffer.from(value)), name);
  }
  // Exchange keys, secrets and Doppler tokens are not mistaken for wallet keys.
  for (const [name, value] of Object.entries(ACCEPTED)) {
    assert.equal(walletSecretProblem(Buffer.from(value)), null, name);
    assert.equal(fieldBytesProblem('apiKey', Buffer.from(value)), null, name);
  }
  for (let i = 0; i < 50; i += 1) assert.equal(walletSecretProblem(Buffer.from(testToken())), null);
  // Eleven words are not a seed phrase; a digit inside a word breaks the run.
  assert.equal(walletSecretProblem(Buffer.from(MNEMONIC.split(' ').slice(0, 11).join(' '))), null);
  assert.equal(walletSecretProblem(Buffer.from(MNEMONIC.replace('test test test', 'test t3st test'))), null);
});

/** Every 8-character window of the key's hex, lower case. */
function keyWindows() {
  const windows = new Set();
  const hex = BARE.toLowerCase();
  for (let i = 0; i + 8 <= hex.length; i += 1) windows.add(hex.slice(i, i + 8));
  return windows;
}

test('intake boundary: wrapped wallet keys and seed phrases on manual and token cards are refused in the intake process; the MCP process never receives their bytes', async (t) => {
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
  const files = [];
  t.after(() => {
    for (const file of files) fs.rmSync(file, { force: true });
  });
  const accepted = [];
  let step = (await credentials.start({ provider: 'manual', exchanges: ['binance'] })).secretStep;
  for (const [name, value] of Object.entries(WRAPPED_SECRETS)) {
    const file = deliverSecret(privateDir(), value);
    files.push(file);
    const answer = await credentials.submit({ stepId: step.stepId, file });
    if (answer.error !== 'VALUE_REFUSED') {
      accepted.push(`manual card: ${name}`);
      step = answer.secretStep ?? answer.retry ?? step;
      continue;
    }
    assert.match(answer.message, /seed phrase|private key/, name);
    assert.equal(fs.existsSync(file), true, `${name}: the file is left in place`);
    step = answer.retry;
  }
  for (const [name, value] of Object.entries(WRAPPED_SECRETS)) {
    const started = await credentials.start({ provider: 'doppler', exchanges: ['binance'] });
    const file = deliverSecret(privateDir(), value);
    files.push(file);
    const answer = await credentials.submit({ stepId: started.secretStep.stepId, file });
    if (answer.error !== 'TOKEN_FORMAT') accepted.push(`token card: ${name}`);
  }
  assert.deepEqual(accepted, [], 'wallet secrets accepted by a card');
  assert.equal(await credentials.keysFor('binance'), null, 'no key was kept');
  assert.equal(pids.length, files.length, 'one intake process per submission');
  assert.ok(pids.every((pid) => Number.isInteger(pid) && pid !== process.pid));
  const all = Buffer.concat(received);
  const text = all.toString('latin1').toLowerCase();
  for (const window of keyWindows()) assert.ok(!text.includes(window), `key fragment ${window} received`);
  assert.ok(!text.includes('test test test'), 'seed words received');
  assert.ok(!text.includes('abandon ability'), 'seed words received');
  const keyBytes = Buffer.from(BARE, 'hex');
  for (let i = 0; i + 4 <= keyBytes.length; i += 1) {
    assert.equal(all.indexOf(keyBytes.subarray(i, i + 4)), -1, 'raw key bytes received');
  }
  for (const line of all.toString('utf8').trim().split('\n')) {
    const reply = JSON.parse(line);
    assert.equal(reply.ok, false, line);
    assert.equal(Object.hasOwn(reply, 'value'), false, line);
  }
});
