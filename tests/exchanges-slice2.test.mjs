// Slice 2, criterion 7: still exactly six tools, and `exchange` accepts all 8 exchanges.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { body, connect } from './helpers.mjs';

const ALL = ['binance', 'bybit', 'okx', 'gate', 'bitget', 'kucoin', 'mexc', 'whitebit'];

test('slice 2: exactly six tools; topup_prepare names all 8 exchanges', async (t) => {
  const session = await connect({ env: {} });
  t.after(() => session.close());
  const { tools } = await session.client.listTools();
  assert.equal(tools.length, 6);
  const prepare = tools.find((tool) => tool.name === 'topup_prepare');
  for (const exchange of ALL) {
    assert.match(prepare.inputSchema.properties.exchange.description, new RegExp(exchange));
  }
  const credentials = tools.find((tool) => tool.name === 'fundkit_credentials');
  assert.equal(credentials.inputSchema.properties.exchanges.maxItems, 8);
});

test('slice 2: every exchange is accepted (CREDENTIALS_NEEDED without keys); an unknown one names all 8', async (t) => {
  const session = await connect({ env: {} });
  t.after(() => session.close());
  for (const exchange of [...ALL, 'OKX', 'gate.com', 'WhiteBIT']) {
    const answer = body(await session.call('topup_prepare', { exchange, amount: '2' }));
    assert.equal(answer.error, 'CREDENTIALS_NEEDED', `${exchange}: ${JSON.stringify(answer)}`);
  }
  const unknown = body(await session.call('topup_prepare', { exchange: 'kraken', amount: '2' }));
  assert.equal(unknown.error, 'UNKNOWN_EXCHANGE');
  for (const exchange of ALL) assert.match(unknown.message, new RegExp(exchange));
  const started = body(await session.call('fundkit_credentials', { provider: 'manual', exchanges: ALL }));
  assert.equal(started.status, 'secret-needed', JSON.stringify(started));
  const refused = body(
    await session.call('fundkit_credentials', { provider: 'manual', exchanges: ['kraken'] }),
  );
  assert.equal(refused.error, 'UNKNOWN_EXCHANGE');
  for (const exchange of ALL) assert.match(refused.message, new RegExp(exchange));
});
