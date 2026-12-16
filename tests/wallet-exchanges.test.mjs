// Spec "Hyperliquid and Aster in fundkit" v2, decisions 1 to 3 (criteria 1 and 3): ten exchanges; the two wallet
// exchanges have no API key pair, take their wallets from the signer, never ask for a wallet key in a card, and answer
// CREDENTIALS_NEEDED naming the missing secret; the eight exchanges work as before without the new secrets.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dopplerNames,
  EXCHANGES,
  exchangeList,
  isWalletExchange,
  WALLET_SECRETS,
} from '../src/credentials/exchanges.mjs';
import { coinOf, HYPEREVM, NETWORKS, tokenOf } from '../src/networks.mjs';
import {
  ASTER_API_TEST_ADDRESS,
  ASTER_TEST_ADDRESS,
  body,
  connect,
  deliverSecret,
  FAKE_KEYS,
  HYPERLIQUID_TEST_ADDRESS,
  HYPERLIQUID_TEST_KEY,
  privateDir,
  startFakeDoppler,
  TEST_KEY,
  testToken,
  WALLET_TEST_SECRETS,
} from './helpers.mjs';

const TEN = [
  'binance',
  'bybit',
  'okx',
  'gate',
  'bitget',
  'kucoin',
  'mexc',
  'whitebit',
  'hyperliquid',
  'aster',
];

test('decision 1: ten exchanges, Hyperliquid and Aster are wallet exchanges with no API key pair', () => {
  assert.deepEqual(Object.keys(EXCHANGES), TEN);
  assert.equal(EXCHANGES.hyperliquid.label, 'Hyperliquid');
  assert.equal(EXCHANGES.aster.label, 'Aster');
  assert.deepEqual(exchangeList(['Hyperliquid', 'ASTER', 'aster']), ['hyperliquid', 'aster']);
  assert.deepEqual(dopplerNames('hyperliquid'), []);
  assert.deepEqual(dopplerNames('aster'), []);
  assert.ok(isWalletExchange('aster') && !isWalletExchange('binance'));
  assert.deepEqual(WALLET_SECRETS, {
    hyperliquid: { key: 'HYPERLIQUID_WALLET_PRIVATE_KEY', address: 'HYPERLIQUID_WALLET_EVM_ADDRESS' },
    aster: { key: 'ASTER_WALLET_PRIVATE_KEY', address: 'ASTER_WALLET_EVM_ADDRESS' },
    asterApi: { key: 'ASTER_API_WALLET_PRIVATE_KEY', address: 'ASTER_API_WALLET_EVM_ADDRESS' },
  });
});

test('decisions 6, 7, 24: USDC on Arbitrum One for Hyperliquid only; USDT for the nine others; HyperEVM is read only', () => {
  assert.equal(coinOf('hyperliquid'), 'USDC');
  for (const exchange of TEN.filter((name) => name !== 'hyperliquid')) assert.equal(coinOf(exchange), 'USDT');
  assert.deepEqual(tokenOf(NETWORKS.arbitrum, 'USDC'), {
    symbol: 'USDC',
    contract: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    decimals: 6,
  });
  assert.equal(tokenOf(NETWORKS.bsc, 'USDC'), null);
  assert.equal(NETWORKS.bsc.ids.hyperliquid, null);
  for (const network of Object.values(NETWORKS)) {
    assert.deepEqual(tokenOf(network, 'USDT'), {
      symbol: 'USDT',
      contract: network.usdt,
      decimals: network.decimals,
    });
  }
  assert.equal(HYPEREVM.chainId, 999);
  assert.equal(HYPEREVM.rpcEnv, 'FUNDKIT_RPC_HYPEREVM');
});

test('decision 1: fundkit_credentials accepts up to ten exchanges; every tool names the ten', async (t) => {
  const session = await connect({ env: {} });
  t.after(() => session.close());
  const { tools } = await session.client.listTools();
  const credentials = tools.find((tool) => tool.name === 'fundkit_credentials');
  assert.equal(credentials.inputSchema.properties.exchanges.maxItems, 10);
  for (const name of ['topup_prepare', 'exchange_balances', 'exchange_transfer', 'withdraw_prepare']) {
    const tool = tools.find((entry) => entry.name === name);
    for (const exchange of TEN) {
      assert.match(tool.inputSchema.properties.exchange.description, new RegExp(exchange));
    }
  }
});

test('decision 3: without Doppler, a wallet exchange answers CREDENTIALS_NEEDED naming its secret and opens the Doppler card only', async (t) => {
  const session = await connect({ env: {} });
  t.after(() => session.close());
  for (const [exchange, ...secrets] of [
    ['hyperliquid', 'HYPERLIQUID_WALLET_PRIVATE_KEY'],
    // Spec v3, decision 2: Aster needs both of its keys.
    ['aster', 'ASTER_WALLET_PRIVATE_KEY', 'ASTER_API_WALLET_PRIVATE_KEY'],
  ]) {
    for (const [tool, args] of [
      ['topup_prepare', { exchange, amount: '5' }],
      ['exchange_balances', { exchange }],
      ['exchange_transfer', { exchange, direction: 'to_trading', amount: '1' }],
      ['withdraw_prepare', { exchange, amount: '5' }],
    ]) {
      const answer = body(await session.call(tool, args));
      assert.equal(answer.error, 'CREDENTIALS_NEEDED', `${tool} ${exchange}: ${JSON.stringify(answer)}`);
      for (const secret of secrets) assert.match(answer.message, new RegExp(secret));
      assert.deepEqual(answer.missingSecrets, secrets);
      assert.equal(answer.then.tool, 'fundkit_credentials');
      assert.equal(answer.then.arguments.provider, 'doppler');
      assert.equal(answer.choiceStep, undefined, 'no manual option for a wallet');
    }
  }
  // Nobody is asked to paste a wallet key: manual entry is refused before any card opens.
  const manual = body(
    await session.call('fundkit_credentials', { provider: 'manual', exchanges: ['hyperliquid'] }),
  );
  assert.equal(manual.error, 'WALLET_KEY_NOT_ENTERED');
  assert.equal(manual.secretStep, undefined);
  const mixed = body(
    await session.call('fundkit_credentials', { provider: 'manual', exchanges: ['binance', 'aster'] }),
  );
  assert.equal(mixed.error, 'WALLET_KEY_NOT_ENTERED');
  const ten = body(await session.call('fundkit_credentials', { provider: 'doppler', exchanges: TEN }));
  assert.equal(ten.status, 'secret-needed');
  assert.equal(ten.secretStep.request.label, 'Doppler Service Token');
  for (const name of [
    'HYPERLIQUID_WALLET_PRIVATE_KEY',
    'ASTER_WALLET_PRIVATE_KEY',
    'ASTER_API_WALLET_PRIVATE_KEY',
  ]) {
    assert.match(ten.secretStep.request.reason, new RegExp(name));
  }
});

async function connected(t, secrets) {
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { ...FAKE_KEYS, HOT_WALLET_PRIVATE_KEY: TEST_KEY, ...secrets },
  });
  t.after(() => doppler.close());
  const session = await connect({
    env: { PATH: process.env.PATH, FUNDKIT_DOPPLER_API: doppler.url },
    makeExchangeClient: async () => ({}),
  });
  t.after(() => session.close());
  const started = body(
    await session.call('fundkit_credentials', { provider: 'doppler', exchanges: ['binance', 'hyperliquid'] }),
  );
  const ready = body(
    await session.call('fundkit_secret_submit', {
      stepId: started.secretStep.stepId,
      file: deliverSecret(privateDir(), token),
    }),
  );
  return { session, ready, doppler };
}

test('decisions 2, 3: with Doppler, a wallet without its key in the config names the missing secret; nothing is asked', async (t) => {
  const { session, ready, doppler } = await connected(t, {});
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  assert.equal(ready.exchangeWallets, undefined);
  const answer = body(await session.call('exchange_balances', { exchange: 'hyperliquid' }));
  assert.equal(answer.error, 'CREDENTIALS_NEEDED');
  assert.match(answer.message, /HYPERLIQUID_WALLET_PRIVATE_KEY is not in the Doppler config/);
  assert.equal(answer.then, undefined);
  assert.equal(answer.secretStep, undefined);
  // The secret added to Doppler later is found by the next call (a fresh signer reads it).
  doppler.secrets.HYPERLIQUID_WALLET_PRIVATE_KEY = HYPERLIQUID_TEST_KEY;
  const later = body(
    await session.call('fundkit_credentials', { provider: 'doppler', exchanges: ['hyperliquid'] }),
  );
  assert.equal(later.status, 'ready');
  const keys = await session.app.credentials.keysFor('hyperliquid');
  assert.deepEqual(keys, { wallet: HYPERLIQUID_TEST_ADDRESS, apiWallet: null, source: 'signer' });
  // The eight exchanges work as before: their API keys are read from Doppler as today.
  const binance = await session.app.credentials.keysFor('binance');
  assert.equal(binance.apiKey, FAKE_KEYS.BINANCE_APIKEY);
});

test('decision 2: the connect answer names the exchange wallets by address; a refused wallet is CREDENTIALS_NEEDED with its code', async (t) => {
  const { session, ready } = await connected(t, {
    ...WALLET_TEST_SECRETS,
    HYPERLIQUID_WALLET_EVM_ADDRESS: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
  });
  assert.equal(ready.status, 'ready');
  assert.deepEqual(ready.exchangeWallets, {
    hyperliquid: { address: HYPERLIQUID_TEST_ADDRESS, refused: 'WALLET_ADDRESS_MISMATCH' },
    aster: ASTER_TEST_ADDRESS,
    asterApi: ASTER_API_TEST_ADDRESS,
  });
  const answer = body(await session.call('withdraw_prepare', { exchange: 'hyperliquid', amount: '5' }));
  assert.equal(answer.error, 'CREDENTIALS_NEEDED');
  assert.match(answer.message, /WALLET_ADDRESS_MISMATCH/);
  const keys = await session.app.credentials.keysFor('aster');
  assert.deepEqual(keys, { wallet: ASTER_TEST_ADDRESS, apiWallet: ASTER_API_TEST_ADDRESS, source: 'signer' });
});
