// Spec v5, change 2: the wallet's Doppler secrets are HOT_WALLET_PRIVATE_KEY (the EVM private key) and
// HOT_WALLET_EVM_ADDRESS (its 0x address). Only the signer fetches them. The signer derives the address
// from the key; when HOT_WALLET_EVM_ADDRESS is present and differs (compared case-insensitively), it
// signs nothing and answers WALLET_ADDRESS_MISMATCH, naming both addresses and never the key. When
// the config omits the name, the signer works as before; a name present with an empty or
// whitespace-only value is present and not an address: refused (repair round 11).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NETWORKS } from '../src/networks.mjs';
import { startSigner } from '../src/signer/client.mjs';
import { startFakeDoppler, TEST_KEY, TEST_KEY_ADDRESS, testToken } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const BARE = TEST_KEY.slice(2).toLowerCase();
const OTHER = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const TO = '0x1111111111111111111111111111111111111111';
const TRANSFER = {
  chainId: NETWORKS.bsc.chainId,
  token: NETWORKS.bsc.usdt,
  to: TO,
  amountUnits: 1n,
  nonce: 0,
  gas: 60_000n,
  gasPrice: 1n,
};

async function signerWith(t, secrets) {
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { HOT_WALLET_PRIVATE_KEY: TEST_KEY, ...secrets },
  });
  t.after(() => doppler.close());
  const lines = [];
  const signer = await startSigner(token, {
    env: { FUNDKIT_DOPPLER_API: doppler.url },
    log: (line) => lines.push(line),
  });
  t.after(() => signer.close());
  return { signer, doppler, lines };
}

test('signer: HOT_WALLET_EVM_ADDRESS equal to the derived address (any letter case) -> signs', async (t) => {
  for (const configured of [
    TEST_KEY_ADDRESS,
    TEST_KEY_ADDRESS.toLowerCase(),
    `0x${TEST_KEY_ADDRESS.slice(2).toUpperCase()}`,
  ]) {
    const { signer, doppler } = await signerWith(t, { HOT_WALLET_EVM_ADDRESS: configured });
    assert.equal(signer.address, TEST_KEY_ADDRESS);
    assert.deepEqual(
      doppler.requests.map((request) => request.names),
      [['HOT_WALLET_PRIVATE_KEY', 'HOT_WALLET_EVM_ADDRESS']],
    );
    const signed = await signer.signTransfer(TRANSFER);
    assert.match(signed.raw, /^0x[0-9a-f]+$/, configured);
    assert.equal(signed.from, TEST_KEY_ADDRESS);
  }
});

test('signer: HOT_WALLET_EVM_ADDRESS absent -> signs as before', async (t) => {
  const { signer, doppler } = await signerWith(t, {});
  assert.equal(signer.address, TEST_KEY_ADDRESS);
  assert.deepEqual(
    doppler.requests.map((request) => request.names),
    [['HOT_WALLET_PRIVATE_KEY', 'HOT_WALLET_EVM_ADDRESS']],
  );
  assert.match((await signer.signTransfer(TRANSFER)).raw, /^0x[0-9a-f]+$/);
});

test('signer: HOT_WALLET_EVM_ADDRESS differs -> every signTransfer refused with WALLET_ADDRESS_MISMATCH naming both addresses, never the key', async (t) => {
  const { signer, lines } = await signerWith(t, { HOT_WALLET_EVM_ADDRESS: OTHER });
  for (const request of [TRANSFER, { ...TRANSFER, nonce: 1 }]) {
    await assert.rejects(signer.signTransfer(request), (error) => {
      assert.equal(error.code, 'WALLET_ADDRESS_MISMATCH');
      assert.ok(error.message.includes(OTHER), error.message);
      assert.ok(error.message.includes(TEST_KEY_ADDRESS), error.message);
      assert.ok(error.message.includes('HOT_WALLET_EVM_ADDRESS'), error.message);
      assert.ok(!error.message.toLowerCase().includes(BARE), 'the message contains the key');
      return true;
    });
  }
  for (const line of lines) assert.ok(!line.toLowerCase().includes(BARE), line);
});

test('signer: HOT_WALLET_EVM_ADDRESS that is not an address (here: the key itself) -> refused, its value never echoed', async (t) => {
  for (const configured of [TEST_KEY, 'not an address', `${TEST_KEY_ADDRESS}00`]) {
    const { signer, lines } = await signerWith(t, { HOT_WALLET_EVM_ADDRESS: configured });
    await assert.rejects(signer.signTransfer(TRANSFER), (error) => {
      assert.equal(error.code, 'WALLET_ADDRESS_MISMATCH');
      assert.ok(error.message.includes(TEST_KEY_ADDRESS), error.message);
      assert.ok(!error.message.includes(configured), error.message);
      assert.ok(!error.message.toLowerCase().includes(BARE), 'the message contains the key');
      return true;
    });
    for (const line of lines) assert.ok(!line.toLowerCase().includes(BARE), line);
  }
});

test('topup_confirm with a mismatched HOT_WALLET_EVM_ADDRESS -> WALLET_ADDRESS_MISMATCH, zero signatures, zero broadcasts, zero transfers', async (t) => {
  const w = await world(t, { rpcProxy: true });
  w.doppler.secrets.HOT_WALLET_EVM_ADDRESS = OTHER;
  let broadcasts = 0;
  w.proxy.onRequest = async (data) => {
    if (data.includes('eth_sendRawTransaction')) broadcasts += 1;
  };
  const session = await w.open();
  const { plan } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
  const answer = (await confirm(session, plan.planId)).answer;
  assert.equal(answer.error, 'WALLET_ADDRESS_MISMATCH', JSON.stringify(answer));
  assert.equal(answer.nothingSent, true);
  assert.ok(answer.message.includes(OTHER) && answer.message.includes(TEST_KEY_ADDRESS), answer.message);
  assert.equal(answer.txHash, undefined);
  const record = JSON.parse(fs.readFileSync(path.join(w.stateDir, 'plans', `${plan.planId}.json`), 'utf8'));
  assert.equal(record.state, 'prepared', 'no signed transaction journaled');
  assert.equal(record.tx, undefined);
  assert.equal(broadcasts, 0);
  assert.equal((await w.outgoing()).length, 0);
  assert.equal(await w.hotTxCount(), 0);
  for (const text of [JSON.stringify(answer), ...w.logs]) assert.ok(!text.toLowerCase().includes(BARE));
});

test('topup_confirm with a matching HOT_WALLET_EVM_ADDRESS -> sent once', async (t) => {
  const w = await world(t);
  w.doppler.secrets.HOT_WALLET_EVM_ADDRESS = TEST_KEY_ADDRESS.toLowerCase();
  const session = await w.open();
  const { plan } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
  const answer = (await confirm(session, plan.planId)).answer;
  assert.equal(answer.status, 'sent', JSON.stringify(answer));
  assert.equal((await w.outgoing()).length, 1);
});

test('signer: HOT_WALLET_EVM_ADDRESS present with an empty or whitespace-only value -> refused, never signs; omitted -> signs', async (t) => {
  for (const configured of ['', ' ', '\t\n ']) {
    const { signer, lines } = await signerWith(t, { HOT_WALLET_EVM_ADDRESS: configured });
    let signatures = 0;
    for (const request of [TRANSFER, { ...TRANSFER, nonce: 1 }]) {
      await assert.rejects(
        signer.signTransfer(request).then((signed) => {
          signatures += 1;
          return signed;
        }),
        (error) => {
          assert.equal(error.code, 'WALLET_ADDRESS_MISMATCH', JSON.stringify(configured));
          assert.ok(error.message.includes('HOT_WALLET_EVM_ADDRESS'), error.message);
          assert.ok(error.message.includes(TEST_KEY_ADDRESS), error.message);
          assert.ok(!error.message.toLowerCase().includes(BARE), 'the message contains the key');
          return true;
        },
      );
    }
    assert.equal(signatures, 0, JSON.stringify(configured));
    for (const line of lines) assert.ok(!line.toLowerCase().includes(BARE), line);
  }
  // Control: the name omitted from the config entirely -> signs as before.
  const { signer } = await signerWith(t, {});
  assert.match((await signer.signTransfer(TRANSFER)).raw, /^0x[0-9a-f]+$/);
});

test('topup_confirm with HOT_WALLET_EVM_ADDRESS present but empty -> WALLET_ADDRESS_MISMATCH, zero signatures, zero broadcasts, zero transfers', async (t) => {
  const w = await world(t, { rpcProxy: true });
  w.doppler.secrets.HOT_WALLET_EVM_ADDRESS = '';
  let broadcasts = 0;
  w.proxy.onRequest = async (data) => {
    if (data.includes('eth_sendRawTransaction')) broadcasts += 1;
  };
  const session = await w.open();
  const { plan } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer;
  const answer = (await confirm(session, plan.planId)).answer;
  assert.equal(answer.error, 'WALLET_ADDRESS_MISMATCH', JSON.stringify(answer));
  assert.equal(answer.nothingSent, true);
  assert.equal(answer.txHash, undefined);
  const record = JSON.parse(fs.readFileSync(path.join(w.stateDir, 'plans', `${plan.planId}.json`), 'utf8'));
  assert.equal(record.state, 'prepared', 'no signed transaction journaled');
  assert.equal(record.tx, undefined);
  assert.equal(broadcasts, 0);
  assert.equal((await w.outgoing()).length, 0);
  assert.equal(await w.hotTxCount(), 0);
});

// Repair round 12, item 3: on a82c99d a HOT_WALLET_EVM_ADDRESS present with a non-string JSON value was
// treated as absent, and the signer signed without the check. Present with any value that is not
// an address string: refused, never signs, and the value is never echoed.
test('signer: HOT_WALLET_EVM_ADDRESS present with a non-string JSON value (null, a number, false, an object) -> refused, zero signatures, value never echoed', async (t) => {
  const marker = 'MARKER-not-an-address';
  for (const configured of [null, 987654321, false, { address: marker }]) {
    const { signer, lines } = await signerWith(t, { HOT_WALLET_EVM_ADDRESS: configured });
    let signatures = 0;
    await assert.rejects(
      signer.signTransfer(TRANSFER).then((signed) => {
        signatures += 1;
        return signed;
      }),
      (error) => {
        assert.equal(error.code, 'WALLET_ADDRESS_MISMATCH', JSON.stringify(configured));
        assert.ok(error.message.includes('HOT_WALLET_EVM_ADDRESS'), error.message);
        assert.ok(error.message.includes(TEST_KEY_ADDRESS), error.message);
        assert.ok(!error.message.includes(marker), error.message);
        assert.ok(!error.message.includes('987654321'), error.message);
        assert.ok(!error.message.toLowerCase().includes(BARE), 'the message contains the key');
        return true;
      },
    );
    assert.equal(signatures, 0, JSON.stringify(configured));
    for (const line of lines) {
      assert.ok(!line.includes(marker) && !line.includes('987654321'), line);
      assert.ok(!line.toLowerCase().includes(BARE), line);
    }
  }
});
