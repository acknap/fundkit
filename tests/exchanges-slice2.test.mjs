// Slice 2, criterion 7: exactly the fundkit tools (nine since Phase B, twelve since Phase C), and `exchange`
// accepts every exchange (ten since spec "Hyperliquid and Aster in fundkit" v2, decision 1).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { body, connect } from './helpers.mjs';

const ALL = [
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
/** The eight exchanges with API keys (manual entry); Hyperliquid and Aster have exchange wallets (decision 3). */
const KEYED = ALL.slice(0, 8);

test('slice 2: exactly twelve tools (Phase C); topup_prepare and the transfer tools name all ten exchanges', async (t) => {
  const session = await connect({ env: {} });
  t.after(() => session.close());
  const { tools } = await session.client.listTools();
  assert.equal(tools.length, 12);
  for (const name of ['topup_prepare', 'exchange_balances', 'exchange_transfer', 'withdraw_prepare']) {
    const tool = tools.find((entry) => entry.name === name);
    for (const exchange of ALL) {
      assert.match(tool.inputSchema.properties.exchange.description, new RegExp(exchange));
    }
  }
  const credentials = tools.find((tool) => tool.name === 'fundkit_credentials');
  assert.equal(credentials.inputSchema.properties.exchanges.maxItems, 10);
});

test('slice 2: every exchange is accepted (CREDENTIALS_NEEDED without keys); an unknown one names all ten', async (t) => {
  const session = await connect({ env: {} });
  t.after(() => session.close());
  for (const exchange of [...ALL, 'OKX', 'gate.com', 'WhiteBIT', 'Hyperliquid']) {
    const answer = body(await session.call('topup_prepare', { exchange, amount: '2' }));
    assert.equal(answer.error, 'CREDENTIALS_NEEDED', `${exchange}: ${JSON.stringify(answer)}`);
  }
  const unknown = body(await session.call('topup_prepare', { exchange: 'kraken', amount: '2' }));
  assert.equal(unknown.error, 'UNKNOWN_EXCHANGE');
  for (const exchange of ALL) assert.match(unknown.message, new RegExp(exchange));
  const started = body(await session.call('fundkit_credentials', { provider: 'manual', exchanges: KEYED }));
  assert.equal(started.status, 'secret-needed', JSON.stringify(started));
  const refused = body(
    await session.call('fundkit_credentials', { provider: 'manual', exchanges: ['kraken'] }),
  );
  assert.equal(refused.error, 'UNKNOWN_EXCHANGE');
  for (const exchange of ALL) assert.match(refused.message, new RegExp(exchange));
});

test('slice 2, decision 5: the card says "Token contract not confirmed by <Exchange>" only when the plan carries it', async () => {
  const { buildPlan } = await import('../src/plan.mjs');
  const { cardText } = await import('../src/card.mjs');
  const { NETWORKS } = await import('../src/networks.mjs');
  const base = {
    exchange: 'whitebit',
    exchangeLabel: 'WhiteBIT',
    network: NETWORKS.bsc,
    hotWallet: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    deposit: { address: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', source: 'test', readAt: 'now' },
    amount: '2',
    amountUnits: 2n,
    balance: '10',
    minimum: { known: false, value: null, field: 'x' },
    now: Date.now(),
  };
  const noted = buildPlan({ ...base, tokenContractNote: 'Token contract not confirmed by WhiteBIT.' });
  assert.match(cardText(noted), /\nToken contract not confirmed by WhiteBIT\.\n/);
  const plain = buildPlan(base);
  assert.equal(Object.hasOwn(plain, 'tokenContractNote'), false);
  assert.doesNotMatch(cardText(plain), /not confirmed/);
});
