// A test world for top-ups: local anvil chains with the mock USDT, fake exchange clients, a fake
// Doppler serving the known test key to the real signer process, and a fake elicitation client.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { encodeFunctionData, erc20Abi, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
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

/**
 * A JSON-RPC proxy in front of anvil. `proxy.fault` (changeable at any time) picks how it misbehaves:
 * - null: forwards everything unchanged (a consistent node);
 * - 'drop': forwards eth_sendRawTransaction, then drops the connection without an answer;
 * - 'error': forwards it (anvil takes the transaction), then answers a JSON-RPC error -32603;
 * - 'swallow': does not forward it and answers a JSON-RPC error -32603 (the node never sees it);
 * - 'estimateFails': answers eth_estimateGas with a JSON-RPC error "insufficient funds for gas * price + value";
 * - 'noReceipt': answers null to eth_getTransactionReceipt and eth_getTransactionByHash and forwards
 *   everything else (a load-balanced or pruned node that lacks the receipt and the transaction);
 * - 'receiptWithheld': answers null to eth_getTransactionReceipt only; eth_getTransactionByHash is
 *   forwarded, so a mined transaction shows its block (a node that lacks the receipt of a block it has);
 * - 'receiptStatus': forwards eth_getTransactionReceipt and replaces the receipt's `status` with
 *   `proxy.receiptStatus` (undefined: the field is omitted), then sets the fields of
 *   `proxy.receiptPatch` (if any, e.g. another `transactionHash`). `proxy.rewritten` counts the rewrites.
 * - 'down': answers every request with a JSON-RPC error -32603 (an RPC node that cannot be read).
 * - 'lookupFails': answers null to eth_getTransactionReceipt and a JSON-RPC error -32603 to
 *   eth_getTransactionByHash, and forwards everything else (a node that lacks the receipt and whose
 *   transaction lookup fails).
 * - 'ack': forwards eth_sendRawTransaction (the node takes the transaction), then answers it with
 *   `proxy.ack(hash)` as the JSON-RPC result, where `hash` is the node's own answer (the function's
 *   return value `undefined` omits the `result` field).
 * `proxy.onRequest(body)` (optional, async) runs before each request is handled, for example to
 * move the test clock while a particular call is in flight.
 */
export async function faultyProxy(target, initialFault) {
  const proxy = {
    fault: initialFault,
    url: null,
    close: null,
    receiptStatus: undefined,
    receiptPatch: null,
    rewritten: 0,
    onRequest: null,
    ack: (hash) => hash,
  };
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', async () => {
      if (proxy.onRequest) await proxy.onRequest(data);
      const { fault } = proxy;
      const isBroadcast = data.includes('eth_sendRawTransaction');
      const withheld =
        (fault === 'noReceipt' && /eth_getTransaction(Receipt|ByHash)/.test(data)) ||
        (fault === 'lookupFails' && data.includes('eth_getTransactionReceipt')) ||
        (fault === 'receiptWithheld' && data.includes('eth_getTransactionReceipt'));
      if (withheld) {
        const { id } = JSON.parse(data);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: null }));
        return undefined;
      }
      if (fault === 'estimateFails' && data.includes('eth_estimateGas')) {
        const { id } = JSON.parse(data);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: 'insufficient funds for gas * price + value' },
          }),
        );
        return undefined;
      }
      const rpcError = () => {
        const { id } = JSON.parse(data);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'internal error' } }));
      };
      if (fault === 'down' || (isBroadcast && fault === 'swallow')) return rpcError();
      if (fault === 'lookupFails' && data.includes('eth_getTransactionByHash')) return rpcError();
      const upstream = await fetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: data,
      });
      const text = await upstream.text();
      if (fault === 'receiptStatus' && data.includes('eth_getTransactionReceipt')) {
        const answer = JSON.parse(text);
        if (answer.result) {
          if (proxy.receiptStatus === undefined) delete answer.result.status;
          else answer.result.status = proxy.receiptStatus;
          Object.assign(answer.result, proxy.receiptPatch ?? {});
          proxy.rewritten += 1;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer));
        return undefined;
      }
      if (isBroadcast && fault === 'drop') {
        req.socket.destroy();
        return undefined;
      }
      if (isBroadcast && fault === 'error') return rpcError();
      if (isBroadcast && fault === 'ack') {
        const answer = JSON.parse(text);
        const result = proxy.ack(answer.result);
        const rewritten = { jsonrpc: '2.0', id: answer.id };
        if (result !== undefined) rewritten.result = result;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rewritten));
        return undefined;
      }
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(text);
      return undefined;
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  proxy.url = `http://127.0.0.1:${server.address().port}`;
  proxy.close = () =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    });
  return proxy;
}

/**
 * One test world: anvil chains (bsc 56, arbitrum 42161) with the mock USDT, the hot wallet funded
 * with `balance` USDT, fake exchanges and Doppler, a state directory, and a connected server.
 * `broadcastFault` ('drop', 'error', 'swallow', 'noReceipt'; `dropBroadcast: true` = 'drop') or
 * `rpcProxy: true` puts a proxy in front of the BSC chain, exposed as `proxy` (see faultyProxy).
 */
export async function world(
  t,
  {
    balance = '10',
    usdtDecimals = {},
    elicit = APPROVE,
    binance = {},
    bybit = {},
    // Slice 2: clients of the other exchanges (for example a real ccxt client on a local transport,
    // tests/wired.mjs), by exchange id.
    exchangeClients = {},
    dropBroadcast = false,
    broadcastFault = dropBroadcast ? 'drop' : null,
    rpcProxy = false,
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
  const proxy = broadcastFault || rpcProxy ? await faultyProxy(chains.bsc.anvil.url, broadcastFault) : null;
  if (proxy) t.after(() => proxy.close());
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { ...FAKE_KEYS, HOT_WALLET_PRIVATE_KEY: TEST_KEY },
  });
  t.after(() => doppler.close());
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-state-'));
  const clients = { binance: fakeBinanceClient(binance), bybit: fakeBybitClient(bybit), ...exchangeClients };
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
  const open = async ({ withDoppler = true, elicitation = true, walletLockWaitMs = undefined } = {}) => {
    // withDoppler: connect the Doppler Service Token through the real card flow.
    const session = await connect(
      {
        env,
        ...(walletLockWaitMs === undefined ? {} : { walletLockWaitMs }),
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
  // anvil answers eth_sendRawTransaction before the automined block's logs can be read (an
  // immediate log read missed the transfer 61 times in 300 on anvil 1.10.1), so wait (at most 5 s)
  // until the hot wallet has no pending transaction left, then read the Transfer events.
  const settled = async (key) => {
    const { client } = chains[key].anvil;
    const count = (blockTag) => client.getTransactionCount({ address: TEST_KEY_ADDRESS, blockTag });
    for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
      const [latest, pending] = await Promise.all([count('latest'), count('pending')]);
      if (latest === pending) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const outgoing = async (key = 'bsc') => {
    await settled(key);
    return (await chains[key].usdt.transfers()).filter((event) => event.args.from === TEST_KEY_ADDRESS);
  };
  return {
    chains,
    proxy,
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

/**
 * A transaction signed with the test key that is exactly `plan`'s transfer (what fundkit's signer
 * would produce), as the journal stores it: {raw, hash, signedAt}. For tests that write journal
 * records by hand; nothing is broadcast.
 */
export async function signedTransfer(plan, { nonce = 0 } = {}) {
  const network = NETWORKS[plan.network.key];
  const raw = await privateKeyToAccount(TEST_KEY).signTransaction({
    chainId: network.chainId,
    type: 'eip1559',
    nonce,
    to: network.usdt,
    value: 0n,
    gas: 100_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: 'transfer',
      args: [plan.depositAddress.address, BigInt(plan.amountUnits)],
    }),
  });
  return { raw, hash: keccak256(raw), signedAt: new Date().toISOString() };
}

/**
 * The nonce reservation confirm journals before signing (repair round 7, F3), bound to `plan`: a
 * hand-written signed record is intact only with it, and only when `nonce` is its transaction's.
 */
export function nonceReservation(plan, nonce) {
  return { planId: plan.planId, planHash: plan.hash, chainId: plan.network.chainId, nonce };
}
