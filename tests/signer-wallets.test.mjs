// Spec "Hyperliquid and Aster in fundkit" v2, decisions 2, 4, 5 and 18 (b), (c); criterion 4: the signer holds the
// exchange-wallet keys, signs only what decision 5 allows, refuses everything else with a code, and a signed CCTP
// deposit carries exactly the fields of decision 18.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  decodeFunctionData,
  erc20Abi,
  getAddress,
  hexToBytes,
  parseTransaction,
  recoverTransactionAddress,
  recoverTypedDataAddress,
} from 'viem';
import * as aster from '../src/aster.mjs';
import {
  addressWord,
  CCTP_EXTENSION,
  CCTP_FORWARDER,
  decodeDepositCall,
  depositProblems,
  RECEIVE_TYPES,
  USDC_ARBITRUM,
  usdcDomain,
} from '../src/cctp.mjs';
import * as hyperliquid from '../src/hyperliquid.mjs';
import { NETWORKS } from '../src/networks.mjs';
import { startSigner } from '../src/signer/client.mjs';
import {
  ASTER_API_TEST_ADDRESS,
  ASTER_API_TEST_KEY,
  ASTER_TEST_ADDRESS,
  ASTER_TEST_KEY,
  HYPERLIQUID_TEST_ADDRESS,
  HYPERLIQUID_TEST_KEY,
  startFakeDoppler,
  TEST_KEY,
  TEST_KEY_ADDRESS,
  testToken,
  WALLET_TEST_SECRETS,
} from './helpers.mjs';

const CHILD = fileURLToPath(new URL('../src/signer/child.mjs', import.meta.url));
const OTHER = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const KEYS = [TEST_KEY, HYPERLIQUID_TEST_KEY, ASTER_TEST_KEY, ASTER_API_TEST_KEY].map((key) => key.slice(2));
const ARB_FEES = { maxFeePerGas: 20_000_000n, maxPriorityFeePerGas: 0n };

function assertNoKey(text, label) {
  for (const key of KEYS) assert.ok(!text.toLowerCase().includes(key), `${label} contains a key`);
}

async function signerWith(t, secrets) {
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { HOT_WALLET_PRIVATE_KEY: TEST_KEY, ...secrets },
  });
  t.after(() => doppler.close());
  const logs = [];
  const signer = await startSigner(token, {
    env: { FUNDKIT_DOPPLER_API: doppler.url },
    log: (line) => logs.push(line),
  });
  t.after(() => signer.close());
  return { signer, doppler, logs };
}

async function refused(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `${error.code}: ${error.message}`);
    assertNoKey(error.message, 'refusal');
    return true;
  });
}

function transfer(network, overrides = {}) {
  return {
    chainId: network.chainId,
    token: network.usdt,
    to: OTHER,
    amountUnits: network.key === 'bsc' ? 2n * 10n ** 18n : 2_000_000n,
    nonce: 0,
    gas: 80_000n,
    ...(network.key === 'bsc' ? { gasPrice: 1_000_000_000n } : ARB_FEES),
    ...overrides,
  };
}

test('decision 2: the signer starts with the hot-wallet secrets only; the exchange wallets are absent', async (t) => {
  const { signer } = await signerWith(t, {});
  assert.equal(signer.address, TEST_KEY_ADDRESS);
  assert.deepEqual(signer.wallets, {});
  await refused(
    signer.signCctpDeposit({
      amountUnits: 5_000_000n,
      maxFeeUnits: 200_000n,
      nonce: 0,
      gas: 400_000n,
      ...ARB_FEES,
    }),
    'WALLET_NOT_CONFIGURED',
  );
  await refused(
    signer.signTransfer({ ...transfer(NETWORKS.bsc), wallet: 'aster', to: aster.ASTER_VAULTS[56] }),
    'WALLET_NOT_CONFIGURED',
  );
  await refused(
    signer.signAsterRequest({ method: 'GET', path: '/fapi/v3/balance' }),
    'WALLET_NOT_CONFIGURED',
  );
  // The hot wallet still signs as before.
  const signed = await signer.signTransfer(transfer(NETWORKS.bsc));
  assert.equal(await recoverTransactionAddress({ serializedTransaction: signed.raw }), TEST_KEY_ADDRESS);
});

test('decision 2: the signer loads the exchange wallets and names only their addresses', async (t) => {
  const { signer, doppler } = await signerWith(t, WALLET_TEST_SECRETS);
  assert.deepEqual(signer.wallets, {
    hyperliquid: { address: HYPERLIQUID_TEST_ADDRESS },
    aster: { address: ASTER_TEST_ADDRESS },
    asterApi: { address: ASTER_API_TEST_ADDRESS },
  });
  assert.deepEqual(doppler.requests[0].names.slice(2), [
    'HYPERLIQUID_WALLET_PRIVATE_KEY',
    'HYPERLIQUID_WALLET_EVM_ADDRESS',
    'ASTER_WALLET_PRIVATE_KEY',
    'ASTER_WALLET_EVM_ADDRESS',
    'ASTER_API_WALLET_PRIVATE_KEY',
    'ASTER_API_WALLET_EVM_ADDRESS',
  ]);
});

test('decision 5 (a): the Aster wallet pays only the Aster vault of the network or the hot wallet', async (t) => {
  const { signer } = await signerWith(t, WALLET_TEST_SECRETS);
  for (const network of [NETWORKS.bsc, NETWORKS.arbitrum]) {
    for (const to of [aster.ASTER_VAULTS[network.chainId], TEST_KEY_ADDRESS]) {
      const signed = await signer.signTransfer({ ...transfer(network), wallet: 'aster', to });
      const tx = parseTransaction(signed.raw);
      assert.equal(
        await recoverTransactionAddress({ serializedTransaction: signed.raw }),
        ASTER_TEST_ADDRESS,
      );
      assert.equal(tx.to.toLowerCase(), network.usdt.toLowerCase());
      const call = decodeFunctionData({ abi: erc20Abi, data: tx.data });
      assert.equal(call.args[0].toLowerCase(), to.toLowerCase());
    }
    // Another address, and the vault of the other network, are refused.
    await refused(
      signer.signTransfer({ ...transfer(network), wallet: 'aster', to: OTHER }),
      'RECIPIENT_REFUSED',
    );
    const elsewhere = network.chainId === 56 ? aster.ASTER_VAULTS[42161] : aster.ASTER_VAULTS[56];
    await refused(
      signer.signTransfer({ ...transfer(network), wallet: 'aster', to: elsewhere }),
      'RECIPIENT_REFUSED',
    );
  }
  // The hot wallet may pay the Aster wallet the signer derived (step 1 of an Aster top-up).
  const step1 = await signer.signTransfer({ ...transfer(NETWORKS.bsc), to: ASTER_TEST_ADDRESS });
  assert.equal(await recoverTransactionAddress({ serializedTransaction: step1.raw }), TEST_KEY_ADDRESS);
});

test('decision 5 (a): the Hyperliquid wallet signs no transfer; a token that is not the configured coin is refused', async (t) => {
  const { signer } = await signerWith(t, WALLET_TEST_SECRETS);
  await refused(
    signer.signTransfer({ ...transfer(NETWORKS.arbitrum), wallet: 'hyperliquid', to: TEST_KEY_ADDRESS }),
    'WALLET_TRANSFER_REFUSED',
  );
  await refused(
    signer.signTransfer({ ...transfer(NETWORKS.arbitrum), wallet: 'asterApi', to: TEST_KEY_ADDRESS }),
    'WALLET_TRANSFER_REFUSED',
  );
  for (const wallet of ['hot', 'aster']) {
    await refused(
      signer.signTransfer({
        ...transfer(NETWORKS.arbitrum),
        wallet,
        token: USDC_ARBITRUM,
        to: aster.ASTER_VAULTS[42161],
      }),
      'TOKEN_NOT_CONFIGURED',
    );
    await refused(
      signer.signTransfer({
        ...transfer(NETWORKS.bsc),
        wallet,
        token: NETWORKS.arbitrum.usdt,
        to: aster.ASTER_VAULTS[56],
      }),
      'TOKEN_NOT_CONFIGURED',
    );
  }
});

test('decision 5 (b): withdraw3 is signed on Mainnet to the hot wallet only, as ccxt signs it', async (t) => {
  const { signer } = await signerWith(t, WALLET_TEST_SECRETS);
  const time = 1797000000123;
  const signed = await signer.signHyperliquidWithdraw({ amount: '4', time, destination: TEST_KEY_ADDRESS });
  assert.deepEqual(signed.action, {
    type: 'withdraw3',
    hyperliquidChain: 'Mainnet',
    signatureChainId: '0x66eee',
    amount: '4',
    time,
    destination: TEST_KEY_ADDRESS,
  });
  assert.equal(signed.nonce, time);
  const recovered = await recoverTypedDataAddress({
    domain: hyperliquid.WITHDRAW_DOMAIN,
    types: hyperliquid.WITHDRAW_TYPES,
    primaryType: 'HyperliquidTransaction:Withdraw',
    message: hyperliquid.withdrawMessage({ amount: '4', destination: TEST_KEY_ADDRESS, time }),
    signature: { r: signed.signature.r, s: signed.signature.s, v: BigInt(signed.signature.v) },
  });
  assert.equal(recovered, HYPERLIQUID_TEST_ADDRESS);
  // The same signature as ccxt 4.5.95's buildWithdrawSig with the same key and payload.
  const { default: ccxt } = await import('ccxt');
  const client = new ccxt.hyperliquid({
    privateKey: HYPERLIQUID_TEST_KEY,
    walletAddress: HYPERLIQUID_TEST_ADDRESS,
  });
  const reference = client.buildWithdrawSig({
    hyperliquidChain: 'Mainnet',
    destination: TEST_KEY_ADDRESS,
    amount: '4',
    time,
  });
  assert.equal(signed.signature.r.toLowerCase(), reference.r.toLowerCase());
  assert.equal(signed.signature.s.toLowerCase(), reference.s.toLowerCase());
  assert.equal(signed.signature.v, reference.v);
  await refused(
    signer.signHyperliquidWithdraw({ amount: '4', time, destination: OTHER }),
    'DESTINATION_REFUSED',
  );
  await refused(signer.signHyperliquidWithdraw({ amount: '4', time }), 'DESTINATION_REFUSED');
  await refused(
    signer.signHyperliquidWithdraw({ amount: '-4', time, destination: TEST_KEY_ADDRESS }),
    'BAD_REQUEST',
  );
});

test('decision 5 (b): a withdraw3 for another hyperliquidChain is refused (raw request)', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { HOT_WALLET_PRIVATE_KEY: TEST_KEY, ...WALLET_TEST_SECRETS },
  });
  t.after(() => doppler.close());
  const run = await runChild(doppler.url, token, [
    {
      id: 1,
      op: 'signHyperliquidWithdraw',
      amount: '4',
      time: 1797000000000,
      destination: TEST_KEY_ADDRESS,
      hyperliquidChain: 'Testnet',
    },
  ]);
  assert.equal(run.lines[1].code, 'HYPERLIQUID_CHAIN_REFUSED');
  assertNoKey(run.stdout + run.stderr, 'output');
});

/** Parse a signed Aster body: its parameters in order, and the string the signature covers. */
function parseBody(body) {
  const at = body.lastIndexOf('&signature=');
  const message = body.slice(0, at);
  const params = Object.fromEntries(new URLSearchParams(message));
  return { message, params, keys: Object.keys(params), signature: body.slice(at + '&signature='.length) };
}

async function requestSigner(message, signature) {
  return recoverTypedDataAddress({
    domain: aster.REQUEST_DOMAIN,
    types: aster.REQUEST_TYPES,
    primaryType: 'Message',
    message: { msg: message },
    signature,
  });
}

test('decision 5 (d): the Aster request signature covers only the listed requests, by the API wallet', async (t) => {
  const { signer } = await signerWith(t, WALLET_TEST_SECRETS);
  const seen = new Set();
  for (const key of [
    'GET /fapi/v3/balance',
    'GET /api/v3/account',
    'POST /fapi/v3/aster/deposit-withdraw-history',
    'POST /fapi/v3/aster/user-withdraw-info',
  ]) {
    const [method, path] = key.split(' ');
    const signed = await signer.signAsterRequest({ method, path });
    const { message, params, keys, signature } = parseBody(signed.body);
    assert.deepEqual(keys, ['nonce', 'user', 'signer']);
    assert.equal(params.user, ASTER_TEST_ADDRESS);
    assert.equal(params.signer, ASTER_API_TEST_ADDRESS);
    assert.match(params.nonce, /^\d{16}$/);
    assert.ok(
      Math.abs(Number(params.nonce) / 1000 - Date.now()) < 60_000,
      'the nonce is the time in microseconds',
    );
    assert.ok(!seen.has(params.nonce), 'a nonce is never repeated');
    seen.add(params.nonce);
    assert.equal(await requestSigner(message, signature), ASTER_API_TEST_ADDRESS);
  }
  const transferParams = {
    amount: '1',
    asset: 'USDT',
    clientTranId: 'ab'.repeat(16),
    kindType: 'SPOT_FUTURE',
  };
  const signed = await signer.signAsterRequest({
    method: 'POST',
    path: '/fapi/v3/asset/wallet/transfer',
    params: transferParams,
  });
  const parsed = parseBody(signed.body);
  assert.deepEqual(parsed.keys, ['amount', 'asset', 'clientTranId', 'kindType', 'nonce', 'user', 'signer']);
  // The same typed-data hash as ccxt 4.5.95's Aster signing (ethEncodeStructuredData + signMessage).
  const { default: ccxt } = await import('ccxt');
  const client = new ccxt.aster({ privateKey: ASTER_API_TEST_KEY });
  const reference = client.signMessage(
    client.ethEncodeStructuredData(aster.REQUEST_DOMAIN, aster.REQUEST_TYPES, { msg: parsed.message }),
    ASTER_API_TEST_KEY,
  );
  assert.equal(parsed.signature.toLowerCase(), reference.toLowerCase());

  for (const [method, path] of [
    ['POST', '/fapi/v3/order'],
    ['GET', '/fapi/v3/aster/user-withdraw-info'],
    ['POST', '/fapi/v1/asset/wallet/transfer'],
    ['DELETE', '/fapi/v3/allOpenOrders'],
    ['POST', '/fapi/v3/aster/user-withdraw'],
  ]) {
    await refused(signer.signAsterRequest({ method, path, params: {} }), 'ASTER_REQUEST_REFUSED');
  }
  for (const params of [
    { ...transferParams, asset: 'USDC' },
    { ...transferParams, kindType: 'FUTURE_FUTURE' },
    { ...transferParams, symbol: 'BTCUSDT' },
    { amount: '1', asset: 'USDT', kindType: 'SPOT_FUTURE' },
  ]) {
    await refused(
      signer.signAsterRequest({ method: 'POST', path: '/fapi/v3/asset/wallet/transfer', params }),
      'ASTER_REQUEST_REFUSED',
    );
  }
  await refused(
    signer.signAsterRequest({ method: 'GET', path: '/fapi/v3/balance', params: { symbol: 'BTCUSDT' } }),
    'ASTER_REQUEST_REFUSED',
  );
});

test('decision 5 (d): the Aster wallet key signs no Aster request; without the API wallet every one is refused', async (t) => {
  const { signer } = await signerWith(t, { ASTER_WALLET_PRIVATE_KEY: ASTER_TEST_KEY });
  assert.deepEqual(signer.wallets, { aster: { address: ASTER_TEST_ADDRESS } });
  const transferParams = {
    amount: '1',
    asset: 'USDT',
    clientTranId: 'ab'.repeat(16),
    kindType: 'SPOT_FUTURE',
  };
  const attempts = [
    ...Object.keys(aster.SIGNED_REQUESTS)
      .filter((key) => key !== 'POST /fapi/v3/aster/user-withdraw')
      .map((key) => {
        const [method, path] = key.split(' ');
        const params = path.endsWith('/wallet/transfer') ? transferParams : {};
        return () => signer.signAsterRequest({ method, path, params });
      }),
    () => signer.signAsterWithdraw({ chainId: 56, amount: '10', fee: '0.5' }),
  ];
  assert.equal(attempts.length, 6);
  for (const attempt of attempts) {
    await assert.rejects(attempt, (error) => {
      assert.equal(error.code, 'WALLET_NOT_CONFIGURED', `${error.code}: ${error.message}`);
      assert.match(error.message, /ASTER_API_WALLET_PRIVATE_KEY/);
      assertNoKey(error.message, 'refusal');
      return true;
    });
  }
  // The Aster wallet key still signs its transfer (decision 5 (a)).
  await signer.signTransfer({ ...transfer(NETWORKS.bsc), wallet: 'aster', to: aster.ASTER_VAULTS[56] });
});

test('decision 5 (d): a request to be signed with the Aster wallet key is refused, also when that key is stored as the API wallet', async (t) => {
  const run = async (secrets) => {
    const token = testToken();
    const doppler = await startFakeDoppler({
      token,
      secrets: { HOT_WALLET_PRIVATE_KEY: TEST_KEY, ...secrets },
    });
    t.after(() => doppler.close());
    const { lines } = await runChild(doppler.url, token, [
      { id: 1, op: 'signAsterRequest', wallet: 'aster', method: 'GET', path: '/fapi/v3/balance', params: {} },
      { id: 2, op: 'signAsterWithdraw', wallet: 'aster', chainId: 56, amount: '1', fee: '0.5' },
      { id: 3, op: 'signAsterRequest', method: 'GET', path: '/fapi/v3/balance', params: {} },
    ]);
    return lines.slice(1);
  };
  const named = await run(WALLET_TEST_SECRETS);
  for (const line of named.slice(0, 2)) {
    assert.equal(line.ok, false, JSON.stringify(line));
    assert.equal(line.code, 'ASTER_REQUEST_REFUSED');
    assert.equal(line.body, undefined);
  }
  assert.equal(named[2].ok, true);
  assert.equal(named[2].signer, ASTER_API_TEST_ADDRESS);
  const same = await run({ ...WALLET_TEST_SECRETS, ASTER_API_WALLET_PRIVATE_KEY: ASTER_TEST_KEY });
  assert.equal(same[2].ok, false);
  assert.equal(same[2].code, 'WALLET_NOT_SEPARATE');
});

test('decision 5 (c): the Aster userSignature is for USDT on chain 56 or 42161 to the Aster wallet, by the Aster wallet key', async (t) => {
  const { signer } = await signerWith(t, WALLET_TEST_SECRETS);
  for (const chainId of [56, 42161]) {
    const signed = await signer.signAsterWithdraw({ chainId, amount: '10', fee: '0.5' });
    const { message, params, keys, signature } = parseBody(signed.body);
    assert.deepEqual(keys, [
      'chainId',
      'asset',
      'amount',
      'fee',
      'receiver',
      'userNonce',
      'userSignature',
      'nonce',
      'user',
      'signer',
    ]);
    assert.equal(params.chainId, String(chainId));
    assert.equal(params.asset, 'USDT');
    assert.equal(params.receiver, ASTER_TEST_ADDRESS);
    const userSigner = await recoverTypedDataAddress({
      domain: aster.withdrawDomain(chainId),
      types: aster.WITHDRAW_TYPES,
      primaryType: 'Action',
      message: {
        type: 'Withdraw',
        destination: ASTER_TEST_ADDRESS,
        'destination Chain': chainId === 56 ? 'BSC' : 'Arbitrum',
        token: 'USDT',
        amount: '10',
        fee: '0.5',
        nonce: BigInt(params.userNonce),
        'aster chain': 'Mainnet',
      },
      signature: params.userSignature,
    });
    assert.equal(userSigner, ASTER_TEST_ADDRESS);
    // ccxt 4.5.95's signWithdrawPayload gives the same userSignature for the same payload.
    const { default: ccxt } = await import('ccxt');
    const client = new ccxt.aster({ privateKey: ASTER_TEST_KEY });
    const reference = client.signWithdrawPayload(
      {
        chainId,
        receiver: ASTER_TEST_ADDRESS,
        asset: 'USDT',
        amount: '10',
        fee: '0.5',
        userNonce: params.userNonce,
      },
      chainId === 56 ? 'BSC' : 'Arbitrum',
    );
    assert.equal(params.userSignature.toLowerCase(), reference.toLowerCase());
    assert.equal(await requestSigner(message, signature), ASTER_API_TEST_ADDRESS);
  }
  await refused(signer.signAsterWithdraw({ chainId: 1, amount: '10', fee: '0.5' }), 'CHAIN_NOT_CONFIGURED');
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { HOT_WALLET_PRIVATE_KEY: TEST_KEY, ...WALLET_TEST_SECRETS },
  });
  t.after(() => doppler.close());
  const run = await runChild(doppler.url, token, [
    { id: 1, op: 'signAsterWithdraw', chainId: 56, amount: '10', fee: '0.5', receiver: OTHER },
    { id: 2, op: 'signAsterWithdraw', chainId: 56, amount: '10', fee: '0.5', asset: 'ETH' },
    { id: 3, op: 'signAsterWithdraw', chainId: 56, amount: '10', fee: '0.5', receiver: TEST_KEY_ADDRESS },
  ]);
  assert.deepEqual(
    run.lines.slice(1).map((line) => line.code),
    ['DESTINATION_REFUSED', 'TOKEN_NOT_CONFIGURED', 'DESTINATION_REFUSED'],
  );
  assertNoKey(run.stdout + run.stderr, 'output');
});

test('decisions 5 (e), 18 (b), (c): a signed CCTP deposit decodes to exactly the fields of decision 18', async (t) => {
  const { signer } = await signerWith(t, WALLET_TEST_SECRETS);
  const before = Math.floor(Date.now() / 1000);
  const request = { amountUnits: 6_000_000n, maxFeeUnits: 200_000n, nonce: 3, gas: 400_000n, ...ARB_FEES };
  const first = await signer.signCctpDeposit(request);
  const second = await signer.signCctpDeposit(request);
  const after = Math.floor(Date.now() / 1000);
  const tx = parseTransaction(first.raw);
  assert.equal(tx.chainId, 42161);
  assert.equal(tx.nonce, 3);
  assert.equal(tx.gas, 400_000n);
  assert.equal(tx.to.toLowerCase(), CCTP_EXTENSION.toLowerCase());
  assert.equal(tx.value ?? 0n, 0n);
  assert.equal(tx.data.slice(0, 10), '0x95878db1');
  assert.equal(await recoverTransactionAddress({ serializedTransaction: first.raw }), TEST_KEY_ADDRESS);
  const { receive, deposit } = decodeDepositCall(tx.data);
  assert.equal(receive.amount, 6_000_000n);
  assert.equal(deposit.amount, 6_000_000n);
  assert.equal(receive.authValidAfter, 0n);
  assert.ok(
    receive.authValidBefore >= BigInt(before + 900) && receive.authValidBefore <= BigInt(after + 900),
  );
  assert.match(receive.authNonce, /^0x[0-9a-f]{64}$/);
  const other = decodeDepositCall(parseTransaction(second.raw).data);
  assert.notEqual(other.receive.authNonce, receive.authNonce, 'a fresh random authNonce on each call');
  const authorizer = await recoverTypedDataAddress({
    domain: usdcDomain(),
    types: RECEIVE_TYPES,
    primaryType: 'ReceiveWithAuthorization',
    message: {
      from: TEST_KEY_ADDRESS,
      to: CCTP_EXTENSION,
      value: 6_000_000n,
      validAfter: 0n,
      validBefore: receive.authValidBefore,
      nonce: receive.authNonce,
    },
    signature: { r: receive.r, s: receive.s, v: BigInt(receive.v) },
  });
  assert.equal(authorizer, TEST_KEY_ADDRESS);
  assert.deepEqual(usdcDomain(), {
    name: 'USD Coin',
    version: '2',
    chainId: 42161,
    verifyingContract: USDC_ARBITRUM,
  });
  assert.equal(deposit.destinationDomain, 19);
  assert.equal(deposit.mintRecipient, `0x${'0'.repeat(24)}${CCTP_FORWARDER.slice(2).toLowerCase()}`);
  assert.equal(deposit.destinationCaller, addressWord(CCTP_FORWARDER));
  assert.equal(deposit.minFinalityThreshold, 1000);
  assert.equal(deposit.maxFee, 200_000n);
  // The 56 bytes of hookData, byte for byte.
  const hook = hexToBytes(deposit.hookData);
  assert.equal(hook.length, 56);
  assert.equal(new TextDecoder().decode(hook.slice(0, 12)), 'cctp-forward');
  assert.deepEqual([...hook.slice(12, 24)], new Array(12).fill(0));
  assert.deepEqual([...hook.slice(24, 28)], [0, 0, 0, 0]);
  assert.deepEqual([...hook.slice(28, 32)], [0, 0, 0, 24]);
  assert.equal(getAddress(`0x${Buffer.from(hook.slice(32, 52)).toString('hex')}`), HYPERLIQUID_TEST_ADDRESS);
  assert.deepEqual([...hook.slice(52, 56)], [0, 0, 0, 0]);
  assert.equal(first.recipient, HYPERLIQUID_TEST_ADDRESS);
  // The MCP side's own check of a signed deposit finds no problem.
  const checked = await depositProblems(first.raw, {
    hotWallet: TEST_KEY_ADDRESS,
    recipient: HYPERLIQUID_TEST_ADDRESS,
    amountUnits: '6000000',
    maxFeeUnits: '200000',
    signedBy: TEST_KEY_ADDRESS,
  });
  assert.deepEqual(checked.problems, []);
  const wrong = await depositProblems(first.raw, {
    hotWallet: TEST_KEY_ADDRESS,
    recipient: ASTER_TEST_ADDRESS,
    amountUnits: '6000001',
    maxFeeUnits: '100000',
  });
  assert.equal(wrong.problems.length, 4, JSON.stringify(wrong.problems));
});

test('decision 5 (e): the CCTP deposit refuses a fee above 1 USDC, an amount not above the fee, another chain', async (t) => {
  const { signer } = await signerWith(t, WALLET_TEST_SECRETS);
  const base = { amountUnits: 6_000_000n, maxFeeUnits: 200_000n, nonce: 0, gas: 400_000n, ...ARB_FEES };
  await refused(signer.signCctpDeposit({ ...base, maxFeeUnits: 1_000_001n }), 'CCTP_FEE_TOO_HIGH');
  await refused(signer.signCctpDeposit({ ...base, amountUnits: 200_000n }), 'CCTP_AMOUNT_NOT_ABOVE_FEE');
  await refused(signer.signCctpDeposit({ ...base, amountUnits: 100_000n }), 'CCTP_AMOUNT_NOT_ABOVE_FEE');
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { HOT_WALLET_PRIVATE_KEY: TEST_KEY, ...WALLET_TEST_SECRETS },
  });
  t.after(() => doppler.close());
  const run = await runChild(doppler.url, token, [
    {
      id: 1,
      op: 'signCctpDeposit',
      chainId: 56,
      amountUnits: '6000000',
      maxFeeUnits: '200000',
      nonce: 0,
      gas: '400000',
      gasPrice: '1',
    },
  ]);
  assert.equal(run.lines[1].code, 'CHAIN_NOT_CONFIGURED');
  // Exactly 1 USDC is still allowed.
  const signed = await signer.signCctpDeposit({ ...base, maxFeeUnits: 1_000_000n });
  assert.equal(decodeDepositCall(parseTransaction(signed.raw).data).deposit.maxFee, 1_000_000n);
});

test('decision 2: an address secret that differs from its key refuses every operation of that wallet only', async (t) => {
  const { signer } = await signerWith(t, {
    ...WALLET_TEST_SECRETS,
    HYPERLIQUID_WALLET_EVM_ADDRESS: OTHER,
    ASTER_WALLET_EVM_ADDRESS: 'not an address',
  });
  assert.equal(signer.wallets.hyperliquid.problem.code, 'WALLET_ADDRESS_MISMATCH');
  assert.equal(signer.wallets.aster.problem.code, 'WALLET_ADDRESS_MISMATCH');
  assert.deepEqual(signer.wallets.asterApi, { address: ASTER_API_TEST_ADDRESS });
  const fees = { nonce: 0, gas: 400_000n, ...ARB_FEES };
  await refused(
    signer.signCctpDeposit({ amountUnits: 6_000_000n, maxFeeUnits: 200_000n, ...fees }),
    'WALLET_ADDRESS_MISMATCH',
  );
  await refused(
    signer.signHyperliquidWithdraw({ amount: '4', time: 1797000000000, destination: TEST_KEY_ADDRESS }),
    'WALLET_ADDRESS_MISMATCH',
  );
  await refused(
    signer.signTransfer({ ...transfer(NETWORKS.bsc), wallet: 'aster', to: aster.ASTER_VAULTS[56] }),
    'WALLET_ADDRESS_MISMATCH',
  );
  await refused(
    signer.signAsterRequest({ method: 'GET', path: '/fapi/v3/balance' }),
    'WALLET_ADDRESS_MISMATCH',
  );
  await refused(
    signer.signAsterWithdraw({ chainId: 56, amount: '10', fee: '0.5' }),
    'WALLET_ADDRESS_MISMATCH',
  );
  // The hot wallet still signs.
  await signer.signTransfer(transfer(NETWORKS.bsc));
  // The matching address secret (any case) is accepted.
  const { signer: matching } = await signerWith(t, {
    ...WALLET_TEST_SECRETS,
    HYPERLIQUID_WALLET_EVM_ADDRESS: HYPERLIQUID_TEST_ADDRESS.toLowerCase(),
    ASTER_API_WALLET_EVM_ADDRESS: OTHER,
  });
  assert.deepEqual(matching.wallets.hyperliquid, { address: HYPERLIQUID_TEST_ADDRESS });
  // A refused API wallet is not replaced by the Aster wallet: the requests are refused.
  await refused(
    matching.signAsterRequest({ method: 'GET', path: '/fapi/v3/balance' }),
    'WALLET_ADDRESS_MISMATCH',
  );
});

test('decision 2: an exchange wallet that is the hot wallet, or a malformed key, signs nothing', async (t) => {
  const { signer } = await signerWith(t, {
    HYPERLIQUID_WALLET_PRIVATE_KEY: TEST_KEY,
    ASTER_WALLET_PRIVATE_KEY: 'not-a-key',
  });
  assert.equal(signer.wallets.hyperliquid.problem.code, 'WALLET_NOT_SEPARATE');
  assert.equal(signer.wallets.aster.problem.code, 'KEY_MALFORMED');
  assert.equal(Object.hasOwn(signer.wallets.aster, 'address'), false);
  await refused(
    signer.signHyperliquidWithdraw({ amount: '4', time: 1797000000000, destination: TEST_KEY_ADDRESS }),
    'WALLET_NOT_SEPARATE',
  );
  await refused(signer.signAsterRequest({ method: 'GET', path: '/fapi/v3/balance' }), 'KEY_MALFORMED');
});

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
  await new Promise((resolve) => {
    const check = () => (stdout.includes('\n') ? resolve() : setTimeout(check, 10));
    check();
  });
  for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  const deadline = Date.now() + 5_000;
  while (stdout.trim().split('\n').length < requests.length + 1 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  child.stdin.on('error', () => {});
  child.stdin.end();
  await exited;
  return {
    stdout,
    stderr,
    lines: stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  };
}

test('decision 4: no answer, no line on stdout or stderr carries any of the four keys', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: {
      HOT_WALLET_PRIVATE_KEY: TEST_KEY,
      ...WALLET_TEST_SECRETS,
      ASTER_WALLET_EVM_ADDRESS: ASTER_TEST_KEY,
    },
  });
  t.after(() => doppler.close());
  const run = await runChild(doppler.url, token, [
    {
      id: 1,
      op: 'signTransfer',
      wallet: 'aster',
      chainId: 56,
      token: NETWORKS.bsc.usdt,
      to: OTHER,
      amountUnits: '1',
      nonce: 0,
      gas: '1',
      gasPrice: '1',
    },
    {
      id: 2,
      op: 'signCctpDeposit',
      chainId: 42161,
      amountUnits: '6000000',
      maxFeeUnits: '200000',
      nonce: 0,
      gas: '400000',
      gasPrice: '1',
    },
    { id: 3, op: 'signHyperliquidWithdraw', amount: '4', time: 1797000000000, destination: TEST_KEY_ADDRESS },
    { id: 4, op: 'signAsterRequest', method: 'GET', path: '/fapi/v3/balance', params: {} },
    { id: 5, op: 'signAsterRequest', method: 'POST', path: `/x/${ASTER_TEST_KEY}`, params: {} },
    { id: 6, op: 'signAsterWithdraw', chainId: 56, amount: '1', fee: '0.5' },
    { id: 7, op: 'nonsense' },
  ]);
  assert.equal(run.lines.length, 8);
  // The Aster address secret holds the key itself: it is never repeated, only refused.
  assert.equal(run.lines[0].wallets.aster.problem.code, 'WALLET_ADDRESS_MISMATCH');
  assertNoKey(run.stdout + run.stderr, 'signer output');
});
