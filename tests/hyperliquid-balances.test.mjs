// Spec "Hyperliquid and Aster in fundkit" v2, decisions 8, 16 and 17; criterion 6: Hyperliquid balances read without a
// key from recorded public `info` answers (tests/fixtures/hyperliquid/info.json), through the pinned ccxt client on a
// local transport.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTransferTools } from '../src/tools/transfer.mjs';
import { createTransferAdapter } from '../src/transfers/index.mjs';
import { hyperliquidInfo } from '../src/venues/hyperliquid-info.mjs';
import { HYPERLIQUID_TEST_ADDRESS } from './helpers.mjs';
import { wiredWallet } from './wired-wallet.mjs';

const RECORDED = JSON.parse(
  fs.readFileSync(new URL('./fixtures/hyperliquid/info.json', import.meta.url), 'utf8'),
);

/** The info route answering the recorded texts of `account` for any user (the wallet's address here). */
function infoRoute(account, overrides = {}) {
  return (request) => {
    const { type } = request.body;
    if (Object.hasOwn(overrides, type)) return overrides[type];
    if (!Object.hasOwn(account, type)) throw new Error(`no recorded ${type}`);
    return account[type];
  };
}

/** The wallet context of the adapters; its signer must never be asked (decision 16: no key is used). */
const wallet = {
  address: HYPERLIQUID_TEST_ADDRESS,
  signer: () => {
    throw new Error('the signer was asked for a balance read');
  },
};

async function balances(route) {
  const { client, requests } = await wiredWallet('hyperliquid', { 'POST /info': route });
  const tools = createTransferTools({
    credentials: {
      keysFor: async () => ({ wallet: HYPERLIQUID_TEST_ADDRESS, apiWallet: null, source: 'signer' }),
      values: () => [],
      refusal: () => null,
    },
    journal: { listTransfers: () => [], transfersDir: '/nonexistent' },
    adapterFor: async (exchange) => createTransferAdapter(exchange, client, wallet),
    log: () => {},
  });
  return { answer: await tools.balances({ exchange: 'hyperliquid' }), requests };
}

test('decision 16: unifiedAccount: the USDC total minus its hold in the spot clearinghouse state', async () => {
  const account = RECORDED.accounts.unifiedAccount;
  const { answer, requests } = await balances(infoRoute(account));
  const spot = JSON.parse(account.spotClearinghouseState).balances.find((row) => row.coin === 'USDC');
  assert.equal(answer.mode, 'unifiedAccount');
  assert.equal(answer.deposit.availableUSDC, '1198.8');
  assert.equal(spot.total, '1198.8');
  assert.equal(answer.deposit.field, 'spot USDC total - hold');
  assert.equal(answer.transferNeeded, false);
  assert.match(answer.message, /no transfer is needed/);
  assert.equal(answer.trading.transferableUSDC, null);
  assert.equal(Object.hasOwn(answer.deposit, 'availableUSDT'), false);
  assert.equal(Object.hasOwn(answer.trading, 'transferableUSDT'), false);
  // Read by the wallet address, without a key: only public info requests, never the exchange endpoint.
  assert.deepEqual(
    requests.map((request) => [request.path, request.body.type, request.body.user]),
    [
      ['/info', 'userAbstraction', HYPERLIQUID_TEST_ADDRESS],
      ['/info', 'userAbstraction', HYPERLIQUID_TEST_ADDRESS],
      ['/info', 'spotClearinghouseState', HYPERLIQUID_TEST_ADDRESS],
    ],
  );
  for (const request of requests) assert.equal(request.host, 'api.hyperliquid.xyz');
});

test('decision 16: a hold is subtracted; a hold above the total is zero available', async () => {
  const spot = (total, held) =>
    JSON.stringify({ balances: [{ coin: 'USDC', token: 0, total, hold: held, entryNtl: '0.0' }] });
  const route = (text) => infoRoute({ userAbstraction: '"unifiedAccount"', spotClearinghouseState: text });
  assert.equal((await balances(route(spot('100.5', '20.25')))).answer.deposit.availableUSDC, '80.25');
  assert.equal((await balances(route(spot('1', '2')))).answer.deposit.availableUSDC, '0');
  // A number instead of a decimal string is unreadable (never converted).
  const number = JSON.stringify({ balances: [{ coin: 'USDC', total: 5, hold: '0' }] });
  const unreadable = (await balances(route(number))).answer;
  assert.equal(unreadable.deposit.availableUSDC, null);
  assert.equal(unreadable.deposit.error, 'BALANCE_UNREADABLE');
});

test('decision 16: disabled and default: the clearinghouse state withdrawable', async () => {
  for (const mode of ['disabled', 'default']) {
    const account = RECORDED.accounts[mode];
    const { answer } = await balances(infoRoute(account));
    assert.equal(answer.mode, mode);
    assert.equal(answer.deposit.availableUSDC, JSON.parse(account.clearinghouseState).withdrawable);
    assert.equal(answer.deposit.field, 'clearinghouseState withdrawable');
    assert.equal(answer.transferNeeded, false);
  }
  assert.equal(
    (await balances(infoRoute(RECORDED.accounts.disabled))).answer.deposit.availableUSDC,
    '115.76',
  );
});

test('decision 16: portfolioMargin and an unknown mode: the balance is unreadable and names the mode', async () => {
  for (const [route, mode] of [
    [infoRoute(RECORDED.accounts.portfolioMargin), 'portfolioMargin'],
    [infoRoute({ userAbstraction: '"dexAbstraction"' }), 'dexAbstraction'],
  ]) {
    const { answer, requests } = await balances(route);
    assert.equal(answer.mode, mode);
    assert.equal(answer.deposit.availableUSDC, null);
    assert.equal(answer.deposit.error, 'BALANCE_UNREADABLE');
    assert.match(answer.deposit.message, new RegExp(`"${mode}"`));
    assert.match(answer.unreadable, new RegExp(mode));
    assert.ok(requests.every((request) => request.body.type === 'userAbstraction'));
  }
});

test('decision 16: the reader itself gives the mode, the amount and whether it is readable', async () => {
  const { client } = await wiredWallet('hyperliquid', {
    'POST /info': infoRoute(RECORDED.accounts.disabled),
  });
  assert.deepEqual(await hyperliquidInfo(client).balance(HYPERLIQUID_TEST_ADDRESS), {
    mode: 'disabled',
    modeText: 'standard (abstraction disabled)',
    readable: true,
    amount: '115.76',
    field: 'clearinghouseState withdrawable',
  });
  const portfolio = await wiredWallet('hyperliquid', {
    'POST /info': infoRoute(RECORDED.accounts.portfolioMargin),
  });
  assert.equal((await hyperliquidInfo(portfolio.client).balance(HYPERLIQUID_TEST_ADDRESS)).readable, false);
});

test('decision 17: exchange_transfer for Hyperliquid moves nothing: no transfer is needed', async () => {
  const { client } = await wiredWallet('hyperliquid', {
    'POST /info': infoRoute(RECORDED.accounts.unifiedAccount),
  });
  const saved = [];
  const tools = createTransferTools({
    credentials: {
      keysFor: async () => ({ wallet: HYPERLIQUID_TEST_ADDRESS, apiWallet: null, source: 'signer' }),
      values: () => [],
      refusal: () => null,
    },
    journal: {
      listTransfers: () => [],
      transfersDir: '/nonexistent',
      transferLock: () => () => {},
      readTransfer: () => null,
      saveTransfer: (record) => saved.push(record),
    },
    adapterFor: async (exchange) => createTransferAdapter(exchange, client, wallet),
    log: () => {},
  });
  const answer = await tools.transfer({ exchange: 'hyperliquid', direction: 'to_trading', amount: '1' });
  assert.equal(answer.status, 'notNeeded');
  assert.equal(answer.nothingMoved, true);
  assert.deepEqual(saved, []);
});
