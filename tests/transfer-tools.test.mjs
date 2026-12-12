// Phase B, step 5: exchange_balances, exchange_transfer and exchange_transfer_status through the MCP server,
// for OKX (client id) and MEXC (no client id); the record is journaled before the exchange call; after a
// lost answer and an MCP restart the transfer is resolved and never sent again (criterion 3).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { TOOL_NAMES } from '../src/server.mjs';
import { transferSession } from './transfer-session.mjs';
import { wiredVenue } from './wired.mjs';

const okxOk = (data) => ({ code: '0', msg: '', data });

async function okxClient(onTransfer) {
  const transfers = [];
  const { client, requests } = await wiredVenue('okx', {
    'GET /api/v5/account/config': okxOk([{ acctLv: '2' }]),
    'GET /api/v5/asset/balances': okxOk([{ ccy: 'USDT', availBal: '12', bal: '12' }]),
    'GET /api/v5/account/max-withdrawal': okxOk([{ ccy: 'USDT', maxWd: '3.5' }]),
    'POST /api/v5/asset/transfer': (request) => {
      onTransfer?.(request);
      transfers.push({ ...request.body, transId: '42', state: 'success' });
      return okxOk([
        {
          transId: '42',
          clientId: request.body.clientId,
          ccy: 'USDT',
          amt: request.body.amt,
          from: '6',
          to: '18',
        },
      ]);
    },
    'GET /api/v5/asset/transfer-state': (request) =>
      okxOk(
        transfers
          .filter((row) => row.clientId === request.query.clientId)
          .map((row) => ({ ...row, ccy: 'USDT' })),
      ),
  });
  client.enableRateLimit = false;
  return { client, requests, transfers };
}

async function mexcClient() {
  const history = [];
  const routes = {
    'GET /api/v3/account': { balances: [{ asset: 'USDT', free: '30', locked: '0' }] },
    'GET /api/v1/private/account/asset/USDT': {
      success: true,
      code: 0,
      data: { currency: 'USDT', availableCash: '5' },
    },
    'POST /api/v3/capital/transfer': () => {
      throw new TypeError('fetch failed: socket hang up');
    },
    'GET /api/v3/capital/transfer': () => ({ rows: history, total: history.length }),
  };
  const { client, requests } = await wiredVenue('mexc', routes);
  client.enableRateLimit = false;
  return { client, requests, history, routes };
}

const posts = (requests, pathname) =>
  requests.filter((request) => request.method === 'POST' && request.path === pathname);

test('twelve tools are registered (nine since Phase B, three more in Phase C)', () => {
  assert.equal(TOOL_NAMES.length, 12);
  for (const name of ['exchange_balances', 'exchange_transfer', 'exchange_transfer_status']) {
    assert.ok(TOOL_NAMES.includes(name));
  }
});

test('OKX through MCP: balances, then a transfer journaled before the exchange call and done', async (t) => {
  let journaledFirst = null;
  let stateDir = null;
  const okx = await okxClient(() => {
    const files = fs.readdirSync(path.join(stateDir, 'transfers')).filter((name) => name.endsWith('.json'));
    journaledFirst = files.map((name) =>
      JSON.parse(fs.readFileSync(path.join(stateDir, 'transfers', name), 'utf8')),
    );
  });
  const { call, session, stateDir: dir } = await transferSession(t, { clients: { okx: okx.client } });
  stateDir = dir;
  const balances = await call('exchange_balances', { exchange: 'okx' });
  assert.deepEqual(
    [
      balances.mode,
      balances.deposit.account,
      balances.deposit.availableUSDT,
      balances.trading.account,
      balances.trading.transferableUSDT,
      balances.transferNeeded,
    ],
    ['acctLv-2', '6', '12', '18', '3.5', true],
  );
  const done = await call('exchange_transfer', { exchange: 'OKX', direction: 'to_trading', amount: '2' });
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(journaledFirst.length, 1);
  assert.equal(journaledFirst[0].state, 'journaled');
  assert.equal(journaledFirst[0].transferId, done.transferId);
  assert.equal(journaledFirst[0].amount, '2');
  const again = await call('exchange_transfer_status', { transferId: done.transferId });
  assert.equal(again.status, 'done');
  assert.equal(posts(okx.requests, '/api/v5/asset/transfer').length, 1);
  const over = await call('exchange_transfer', { exchange: 'okx', direction: 'to_deposit', amount: '3.6' });
  assert.equal(over.error, 'TRANSFER_EXCEEDS_AVAILABLE');
  // The tool's input schema refuses another direction before fundkit runs.
  const bad = await session.call('exchange_transfer', {
    exchange: 'okx',
    direction: 'sideways',
    amount: '1',
  });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /direction/);
  assert.equal(posts(okx.requests, '/api/v5/asset/transfer').length, 1);
});

test('MEXC: a lost answer, an MCP restart, then status resolves it from history; the transfer is never sent twice', async (t) => {
  const mexc = await mexcClient();
  const first = await transferSession(t, { clients: { mexc: mexc.client } });
  const unknown = await first.call('exchange_transfer', {
    exchange: 'mexc',
    direction: 'to_trading',
    amount: '4',
  });
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  assert.doesNotMatch(unknown.message, /[Nn]othing (was )?moved/);
  assert.equal(posts(mexc.requests, '/api/v3/capital/transfer').length, 1);
  await first.session.close();
  // A fresh server on the same journal (T3 restarted the MCP process).
  const second = await transferSession(t, { clients: { mexc: mexc.client }, stateDir: first.stateDir });
  assert.equal(
    (await second.call('exchange_transfer_status', { transferId: unknown.transferId })).status,
    'unknown',
  );
  mexc.history.push({
    tranId: 't1',
    asset: 'USDT',
    amount: '4',
    fromAccountType: 'SPOT',
    toAccountType: 'FUTURES',
    status: 'SUCCESS',
    timestamp: Date.now(),
  });
  const done = await second.call('exchange_transfer_status', { transferId: unknown.transferId });
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.exchangeId, 't1');
  assert.equal(posts(mexc.requests, '/api/v3/capital/transfer').length, 1);
});

test('credentials missing: the credentials-needed answer, nothing read; an unknown transfer id is refused', async (t) => {
  const okx = await okxClient();
  const { call } = await transferSession(t, { clients: { okx: okx.client }, exchanges: [] });
  const needed = await call('exchange_transfer', { exchange: 'okx', direction: 'to_trading', amount: '1' });
  assert.equal(needed.error, 'CREDENTIALS_NEEDED');
  assert.deepEqual(needed.resume, {
    tool: 'exchange_transfer',
    arguments: { exchange: 'okx', direction: 'to_trading', amount: '1' },
  });
  assert.equal(okx.requests.length, 0);
  assert.equal((await call('exchange_balances', { exchange: 'okx' })).error, 'CREDENTIALS_NEEDED');
  assert.equal((await call('exchange_transfer_status', { transferId: 'tp-1' })).error, 'TRANSFER_UNKNOWN');
  assert.equal(
    (await call('exchange_transfer_status', { transferId: `tr-${'a'.repeat(32)}` })).error,
    'TRANSFER_UNKNOWN',
  );
  assert.equal(
    (await call('exchange_transfer', { exchange: 'kraken', direction: 'to_trading', amount: '1' })).error,
    'UNKNOWN_EXCHANGE',
  );
});
