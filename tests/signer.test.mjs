import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeFunctionData, erc20Abi, parseTransaction, recoverTransactionAddress, keccak256 } from 'viem';
import { NETWORKS } from '../src/networks.mjs';
import { startSigner } from '../src/signer/client.mjs';
import { startFakeDoppler, TEST_KEY, TEST_KEY_ADDRESS, testToken } from './helpers.mjs';

const CHILD = fileURLToPath(new URL('../src/signer/child.mjs', import.meta.url));
const TO = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const BARE = TEST_KEY.slice(2);

function assertNoKey(text, label) {
  assert.ok(!text.toLowerCase().includes(BARE.toLowerCase()), `${label} contains the key`);
}

/** Run the child with raw pipes: send the token, then `requests`; collect all stdout and stderr. */
async function runChild(dopplerUrl, token, requests = []) {
  const child = spawn(process.execPath, [CHILD], {
    env: { PATH: process.env.PATH, FUNDKIT_DOPPLER_API: dopplerUrl },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdin.write(`${JSON.stringify({ token })}\n`);
  // Wait for the ready/error line before sending requests.
  await new Promise((resolve) => {
    const check = () => (stdout.includes('\n') ? resolve() : setTimeout(check, 10));
    check();
  });
  for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  child.stdin.on('error', () => {});
  child.stdin.end();
  const code = await exited;
  return {
    stdout,
    stderr,
    code,
    lines: stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  };
}

function transferRequest(overrides = {}) {
  return {
    id: 1,
    op: 'signTransfer',
    chainId: 56,
    token: NETWORKS.bsc.usdt,
    to: TO,
    amountUnits: (2n * 10n ** 18n).toString(),
    nonce: 0,
    gas: '60000',
    gasPrice: '3000000000',
    ...overrides,
  };
}

test('signer: address and a transfer signed for a configured network', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets: { HOT_WALLET_PRIVATE_KEY: TEST_KEY } });
  t.after(() => doppler.close());
  const signer = await startSigner(token, { env: { FUNDKIT_DOPPLER_API: doppler.url } });
  t.after(() => signer.close());
  assert.equal(signer.address, TEST_KEY_ADDRESS);
  assert.deepEqual(
    doppler.requests.map((request) => request.names),
    // Spec "Hyperliquid and Aster in fundkit" v2, decision 2: the signer also asks for the six exchange-wallet secrets.
    [
      [
        'HOT_WALLET_PRIVATE_KEY',
        'HOT_WALLET_EVM_ADDRESS',
        'HYPERLIQUID_WALLET_PRIVATE_KEY',
        'HYPERLIQUID_WALLET_EVM_ADDRESS',
        'ASTER_WALLET_PRIVATE_KEY',
        'ASTER_WALLET_EVM_ADDRESS',
        'ASTER_API_WALLET_PRIVATE_KEY',
        'ASTER_API_WALLET_EVM_ADDRESS',
      ],
    ],
  );

  for (const [network, fees] of [
    [NETWORKS.bsc, { gasPrice: '3000000000' }],
    [NETWORKS.arbitrum, { maxFeePerGas: '20000000', maxPriorityFeePerGas: '0' }],
  ]) {
    const amountUnits = network.key === 'bsc' ? 2n * 10n ** 18n : 2_000_000n;
    const signed = await signer.signTransfer({
      chainId: network.chainId,
      token: network.usdt,
      to: TO,
      amountUnits,
      nonce: 7,
      gas: 65_000n,
      ...Object.fromEntries(Object.entries(fees).map(([k, v]) => [k, BigInt(v)])),
    });
    assert.equal(signed.hash, keccak256(signed.raw));
    const tx = parseTransaction(signed.raw);
    assert.equal(tx.chainId, network.chainId);
    assert.equal(tx.to.toLowerCase(), network.usdt.toLowerCase());
    assert.equal(tx.nonce, 7);
    assert.equal(tx.value ?? 0n, 0n);
    const call = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    assert.equal(call.functionName, 'transfer');
    assert.deepEqual(call.args, [TO, amountUnits]);
    assert.equal(await recoverTransactionAddress({ serializedTransaction: signed.raw }), TEST_KEY_ADDRESS);
  }
});

test('signer: refuses another chain id, another token, a bad recipient or amount', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets: { HOT_WALLET_PRIVATE_KEY: TEST_KEY } });
  t.after(() => doppler.close());
  const signer = await startSigner(token, { env: { FUNDKIT_DOPPLER_API: doppler.url } });
  t.after(() => signer.close());
  const base = {
    chainId: 56,
    token: NETWORKS.bsc.usdt,
    to: TO,
    amountUnits: 1n,
    nonce: 0,
    gas: 60_000n,
    gasPrice: 1n,
  };
  const cases = [
    [{ chainId: 1 }, 'CHAIN_NOT_CONFIGURED'],
    [{ chainId: 42161 }, 'TOKEN_NOT_CONFIGURED'],
    [{ token: '0xdAC17F958D2ee523a2206206994597C13D831ec7' }, 'TOKEN_NOT_CONFIGURED'],
    [{ to: '0x1234' }, 'ADDRESS_INVALID'],
    [{ amountUnits: 0n }, 'BAD_REQUEST'],
  ];
  for (const [change, code] of cases) {
    await assert.rejects(signer.signTransfer({ ...base, ...change }), (error) => {
      assert.equal(
        error.code,
        code,
        JSON.stringify(change, (k, v) => (typeof v === 'bigint' ? `${v}` : v)),
      );
      return true;
    });
  }
});

test('signer: stdout and stderr never contain the key, on success and every error path', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets: { HOT_WALLET_PRIVATE_KEY: TEST_KEY } });
  t.after(() => doppler.close());

  // Success, then refused and malformed requests.
  const ok = await runChild(doppler.url, token, [
    { id: 1, op: 'address' },
    transferRequest(),
    transferRequest({ id: 2, chainId: 1 }),
    transferRequest({ id: 3, gas: 'not-a-number' }),
    { id: 4, op: 'exportKey' },
    'not json at all',
  ]);
  assert.equal(ok.lines[0].t, 'ready');
  assert.equal(ok.lines[0].address, TEST_KEY_ADDRESS);
  assertNoKey(ok.stdout + ok.stderr, 'success run');
  assert.ok(ok.lines.some((line) => line.id === 4 && line.ok === false));

  // The key without 0x is accepted too.
  doppler.secrets.HOT_WALLET_PRIVATE_KEY = BARE;
  const bare = await runChild(doppler.url, token, [{ id: 1, op: 'address' }]);
  assert.equal(bare.lines[0].address, TEST_KEY_ADDRESS);
  assertNoKey(bare.stdout + bare.stderr, 'bare key run');

  // Malformed keys: wrong characters, wrong length, out of the curve's range.
  for (const malformed of [
    `${TEST_KEY.slice(0, -1)}z`,
    `${TEST_KEY}00`,
    `0x${'f'.repeat(64)}`,
    `0x${'0'.repeat(64)}`,
    ` ${TEST_KEY} extra`,
  ]) {
    doppler.secrets.HOT_WALLET_PRIVATE_KEY = malformed;
    const run = await runChild(doppler.url, token);
    assert.equal(run.lines[0].t, 'error');
    assert.equal(run.lines[0].code, 'KEY_MALFORMED');
    assert.notEqual(run.code, 0);
    assertNoKey(run.stdout + run.stderr, `malformed ${malformed.length}`);
    assert.ok(!(run.stdout + run.stderr).includes(malformed.trim().slice(2, 40)));
  }

  // Doppler errors: rejected token, missing secret, server failure.
  doppler.secrets.HOT_WALLET_PRIVATE_KEY = TEST_KEY;
  const rejected = await runChild(doppler.url, testToken());
  assert.equal(rejected.lines[0].code, 'TOKEN_REJECTED');
  assertNoKey(rejected.stdout + rejected.stderr, 'rejected token run');
  delete doppler.secrets.HOT_WALLET_PRIVATE_KEY;
  const missing = await runChild(doppler.url, token);
  assert.equal(missing.lines[0].code, 'MISSING_SECRETS');
  doppler.status = 500;
  const failing = await runChild(doppler.url, token);
  assert.equal(failing.lines[0].code, 'DOPPLER_UNAVAILABLE');
  for (const run of [missing, failing]) assertNoKey(run.stdout + run.stderr, 'doppler error run');
  // The token itself never appears in the child's output either.
  for (const run of [ok, bare, rejected, missing, failing]) {
    assert.ok(!(run.stdout + run.stderr).includes(token));
  }
});

test('signer client: startSigner rejects with the coded reason when the key cannot be loaded', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets: { HOT_WALLET_PRIVATE_KEY: 'nope' } });
  t.after(() => doppler.close());
  const lines = [];
  await assert.rejects(
    startSigner(token, { env: { FUNDKIT_DOPPLER_API: doppler.url }, log: (line) => lines.push(line) }),
    (error) => error.code === 'KEY_MALFORMED' && !error.message.includes('nope'),
  );
});

// Follow-up spec v1, decision 3: the hot-wallet secrets are HOT_WALLET_PRIVATE_KEY and HOT_WALLET_EVM_ADDRESS; the old
// names are no longer read. A Doppler config that holds only the old names answers MISSING_SECRETS naming the new key.
test('signer: a Doppler config with only the old names WALLET_PRIVATE_KEY and WALLET_EVM_ADDRESS answers MISSING_SECRETS', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { WALLET_PRIVATE_KEY: TEST_KEY, WALLET_EVM_ADDRESS: TEST_KEY_ADDRESS },
  });
  t.after(() => doppler.close());
  const run = await runChild(doppler.url, token);
  assert.equal(run.lines[0].code, 'MISSING_SECRETS', run.stdout);
  assert.match(run.lines[0].message, /HOT_WALLET_PRIVATE_KEY/);
  assert.doesNotMatch(run.stdout, /(^|[^_A-Z])WALLET_PRIVATE_KEY/);
  assertNoKey(run.stdout + run.stderr, 'old-names run');
  assert.deepEqual(
    doppler.requests.map((request) => request.names),
    // Spec "Hyperliquid and Aster in fundkit" v2, decision 2: the signer also asks for the six exchange-wallet secrets.
    [
      [
        'HOT_WALLET_PRIVATE_KEY',
        'HOT_WALLET_EVM_ADDRESS',
        'HYPERLIQUID_WALLET_PRIVATE_KEY',
        'HYPERLIQUID_WALLET_EVM_ADDRESS',
        'ASTER_WALLET_PRIVATE_KEY',
        'ASTER_WALLET_EVM_ADDRESS',
        'ASTER_API_WALLET_PRIVATE_KEY',
        'ASTER_API_WALLET_EVM_ADDRESS',
      ],
    ],
  );
  await assert.rejects(
    startSigner(token, { env: { FUNDKIT_DOPPLER_API: doppler.url } }),
    (error) => error.code === 'MISSING_SECRETS' && /HOT_WALLET_PRIVATE_KEY/.test(error.message),
  );
});
