// A test world for top-ups: local anvil chains with the mock USDT, fake exchange clients, a fake
// Doppler serving the known test key to the real signer process, and a fake elicitation client.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { NETWORKS } from '../src/networks.mjs';
import { installUsdt, startAnvil } from './anvil.mjs';
import { fakeBinanceClient, fakeBybitClient } from './fakes.mjs';
import {
  body,
  connect,
  deliverSecret,
  FAKE_KEYS,
  privateDir,
  startFakeDoppler,
  TEST_KEY,
  TEST_KEY_ADDRESS,
  testToken,
} from './helpers.mjs';

export const UNITS = { bsc: 10n ** 18n, arbitrum: 10n ** 6n };
export const APPROVE = () => ({ action: 'accept', content: { decision: 'approve' } });

/** A JSON-RPC proxy in front of anvil that forwards eth_sendRawTransaction and then drops the answer. */
async function droppingProxy(target) {
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', async () => {
      const upstream = await fetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: data,
      });
      const text = await upstream.text();
      if (data.includes('eth_sendRawTransaction')) {
        req.socket.destroy();
        return;
      }
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(text);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

/**
 * One test world: anvil chains (bsc 56, arbitrum 42161) with the mock USDT, the hot wallet funded
 * with `balance` USDT, fake exchanges and Doppler, a state directory, and a connected server.
 */
export async function world(
  t,
  {
    balance = '10',
    usdtDecimals = {},
    elicit = APPROVE,
    binance = {},
    bybit = {},
    dropBroadcast = false,
  } = {},
) {
  const chains = {};
  for (const key of ['bsc', 'arbitrum']) {
    const network = NETWORKS[key];
    const anvil = await startAnvil({ chainId: network.chainId });
    t.after(() => anvil.stop());
    const usdt = await installUsdt(anvil, network, { decimals: usdtDecimals[key] ?? network.decimals });
    const [whole, fraction = ''] = balance.split('.');
    const decimals = usdtDecimals[key] ?? network.decimals;
    await usdt.mint(TEST_KEY_ADDRESS, BigInt(whole + fraction.padEnd(decimals, '0')));
    chains[key] = { anvil, usdt, network };
  }
  const proxy = dropBroadcast ? await droppingProxy(chains.bsc.anvil.url) : null;
  if (proxy) t.after(() => proxy.close());
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { ...FAKE_KEYS, HOT_WALLET_PRIVATE_KEY: TEST_KEY },
  });
  t.after(() => doppler.close());
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-state-'));
  const clients = { binance: fakeBinanceClient(binance), bybit: fakeBybitClient(bybit) };
  const clock = { offsetMs: 0 };
  /** How many exchange clients each session built, per exchange. */
  const builds = {};
  const env = {
    PATH: process.env.PATH,
    FUNDKIT_DOPPLER_API: doppler.url,
    FUNDKIT_STATE_DIR: stateDir,
    FUNDKIT_RPC_BSC: proxy?.url ?? chains.bsc.anvil.url,
    FUNDKIT_RPC_ARBITRUM: chains.arbitrum.anvil.url,
  };
  const logs = [];
  const answers = { elicit };
  const open = async ({ withDoppler = true, elicitation = true } = {}) => {
    // withDoppler: connect the Doppler Service Token through the real card flow.
    const session = await connect(
      {
        env,
        makeExchangeClient: async (exchange) => {
          builds[exchange] = (builds[exchange] ?? 0) + 1;
          return clients[exchange];
        },
        now: () => Date.now() + clock.offsetMs,
        write: (line) => logs.push(line),
      },
      { elicit: elicitation ? (params) => answers.elicit(params) : null },
    );
    t.after(() => session.close());
    if (withDoppler) {
      const started = body(
        await session.call('fundkit_credentials', { provider: 'doppler', exchanges: ['binance', 'bybit'] }),
      );
      const file = deliverSecret(privateDir(), token);
      const ready = body(
        await session.call('fundkit_secret_submit', { stepId: started.secretStep.stepId, file }),
      );
      assert.equal(ready.status, 'ready', JSON.stringify(ready));
      assert.equal(ready.hotWallet, TEST_KEY_ADDRESS);
    }
    return session;
  };
  const hotTxCount = async (key = 'bsc') =>
    chains[key].anvil.client.getTransactionCount({ address: TEST_KEY_ADDRESS });
  const outgoing = async (key = 'bsc') =>
    (await chains[key].usdt.transfers()).filter((event) => event.args.from === TEST_KEY_ADDRESS);
  return {
    chains,
    clients,
    builds,
    clock,
    env,
    open,
    stateDir,
    hotTxCount,
    outgoing,
    logs,
    answers,
    doppler,
    token,
  };
}

export async function prepare(session, args) {
  const result = await session.call('topup_prepare', args);
  return { result, answer: body(result) };
}

export async function confirm(session, planId, options = undefined) {
  const result = await session.call('topup_confirm', { planId }, options);
  return { result, answer: body(result) };
}
