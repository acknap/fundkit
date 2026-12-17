// Shared test helpers: a fake Doppler API, secret files as a host card delivers them, and an
// in-process MCP client connected to a fundkit server.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createFundkitServer } from '../src/server.mjs';

/** A well-formed Doppler Service Token for tests. */
export function testToken() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const chars = Array.from(crypto.randomBytes(43), (byte) => alphabet[byte % alphabet.length]).join('');
  return `dp.st.dev.${chars}`;
}

/** Known test key (anvil's default account 0) and its address. Never a real wallet. */
export const TEST_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
export const TEST_KEY_ADDRESS = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

/**
 * Exchange-wallet test keys (anvil's default accounts 5, 6 and 7) and their addresses (spec "Hyperliquid and Aster in
 * fundkit" v2): the Hyperliquid wallet, the Aster wallet and the Aster API wallet. Never real wallets; accounts
 * 5 to 7, because tests/anvil.mjs deploys its stand-ins from account 1.
 */
export const HYPERLIQUID_TEST_KEY = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba';
export const HYPERLIQUID_TEST_ADDRESS = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc';
export const ASTER_TEST_KEY = '0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e';
export const ASTER_TEST_ADDRESS = '0x976EA74026E726554dB657fA54763abd0C3a0aa9';
export const ASTER_API_TEST_KEY = '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356';
export const ASTER_API_TEST_ADDRESS = '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955';
/**
 * The names the signer asks Doppler for: the hot wallet, then the six exchange-wallet secrets (spec "Hyperliquid and
 * Aster in fundkit" v2, decision 2).
 */
export const SIGNER_SECRET_NAMES = Object.freeze([
  'HOT_WALLET_PRIVATE_KEY',
  'HOT_WALLET_EVM_ADDRESS',
  'HYPERLIQUID_WALLET_PRIVATE_KEY',
  'HYPERLIQUID_WALLET_EVM_ADDRESS',
  'ASTER_WALLET_PRIVATE_KEY',
  'ASTER_WALLET_EVM_ADDRESS',
  'ASTER_API_WALLET_PRIVATE_KEY',
  'ASTER_API_WALLET_EVM_ADDRESS',
]);
/** The Doppler secrets of the three exchange wallets, as a config holds them. */
export const WALLET_TEST_SECRETS = Object.freeze({
  HYPERLIQUID_WALLET_PRIVATE_KEY: HYPERLIQUID_TEST_KEY,
  ASTER_WALLET_PRIVATE_KEY: ASTER_TEST_KEY,
  ASTER_API_WALLET_PRIVATE_KEY: ASTER_API_TEST_KEY,
});

/** Fake exchange API credentials (never real). */
export const FAKE_KEYS = Object.freeze({
  BINANCE_APIKEY: 'binanceTestApiKey0123456789',
  BINANCE_SECRET: 'binanceTestSecret0123456789',
  BYBIT_APIKEY: 'bybitTestApiKey01234',
  BYBIT_SECRET: 'bybitTestSecret0123456789',
  OKX_APIKEY: 'okxTestApiKey0123456789',
  OKX_SECRET: 'okxTestSecret0123456789',
  OKX_PASSWORD: 'okxTestPassphrase-1',
  GATE_APIKEY: 'gateTestApiKey0123456789',
  GATE_SECRET: 'gateTestSecret0123456789',
  BITGET_APIKEY: 'bitgetTestApiKey0123456789',
  BITGET_SECRET: 'bitgetTestSecret0123456789',
  BITGET_PASSWORD: 'bitgetTestPassphrase2',
  KUCOIN_APIKEY: 'kucoinTestApiKey0123456789',
  KUCOIN_SECRET: 'kucoinTestSecret0123456789',
  KUCOIN_PASSWORD: 'kucoinTestPassphrase3',
  MEXC_APIKEY: 'mexcTestApiKey0123456789',
  MEXC_SECRET: 'mexcTestSecret0123456789',
  WHITEBIT_APIKEY: 'whitebitTestApiKey0123456789',
  WHITEBIT_SECRET: 'whitebitTestSecret0123456789',
});

/**
 * A local HTTP server speaking Doppler's secrets download endpoint. `secrets` is the config;
 * `token` the only accepted bearer token; `requests` records each request's name filter.
 * Like Doppler, it returns only the requested names that exist, plus metadata names.
 */
export async function startFakeDoppler({ token, secrets = {}, status = null } = {}) {
  const requests = [];
  const fake = { url: null, requests, secrets: { ...secrets }, status, close: null };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const names = (url.searchParams.get('secrets') ?? '').split(',').filter(Boolean);
    requests.push({ path: url.pathname, names, auth: req.headers.authorization === `Bearer ${token}` });
    const answer = (code, payload) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (fake.status) return answer(fake.status, { messages: ['failure'] });
    if (url.pathname !== '/v3/configs/config/secrets/download') return answer(404, {});
    if (req.headers.authorization !== `Bearer ${token}`) return answer(401, { messages: ['bad token'] });
    const answerBody = { DOPPLER_PROJECT: 'fundkit', DOPPLER_CONFIG: 'dev', DOPPLER_ENVIRONMENT: 'dev' };
    for (const name of names) if (Object.hasOwn(fake.secrets, name)) answerBody[name] = fake.secrets[name];
    return answer(200, answerBody);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${server.address().port}`;
  fake.close = () =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    });
  return fake;
}

/** A private directory like the one a host card writes into (0700). */
export function privateDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-test-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

/** Write `value` the way T3 Code's request_secret with file delivery does: 0600, random name. */
export function deliverSecret(dir, value) {
  const file = path.join(dir, crypto.randomBytes(16).toString('hex'));
  fs.writeFileSync(file, `${value}\n`, { mode: 0o600 });
  return file;
}

/** Parse a fundkit tool result (one JSON text block). */
export function body(result) {
  assert(result?.content?.[0]?.type === 'text', 'tool result has no text block');
  return JSON.parse(result.content[0].text);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * Follow-ups, decision 6: manual entry without a Doppler session opens the Doppler Service Token
 * card first. When `reply` is that card, answer it with `token` through `submit(stepId, file)` and
 * return the next reply (the first key card); any other reply is returned unchanged. On this path the
 * exchange keys are not read from Doppler.
 */
export async function pastTokenCard(reply, submit, token = testToken()) {
  if (reply?.secretStep?.request?.label !== 'Doppler Service Token') return reply;
  return submit(reply.secretStep.stepId, deliverSecret(privateDir(), token));
}

/**
 * A fundkit server and an MCP client linked in memory. `elicit` answers confirmation cards
 * (null: the client declares no elicitation support). Every JSON-RPC message in either
 * direction is kept in `messages` (serialized).
 */
export async function connect(options = {}, { elicit = null } = {}) {
  // Never write into the real state directory from a test.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-state-'));
  const env = { FUNDKIT_STATE_DIR: stateDir, ...(options.env ?? {}) };
  const fundkit = createFundkitServer({ ...options, env });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const messages = [];
  const tap = (transport) => {
    const send = transport.send.bind(transport);
    transport.send = (message, extra) => {
      messages.push(JSON.stringify(message));
      return send(message, extra);
    };
  };
  tap(clientTransport);
  tap(serverTransport);
  const client = new Client(
    { name: 'fundkit-test', version: '0.0.0' },
    { capabilities: elicit ? { elicitation: {} } : {} },
  );
  const cards = [];
  if (elicit) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      cards.push(request.params);
      return elicit(request.params);
    });
  }
  await fundkit.connect(serverTransport);
  await client.connect(clientTransport);
  // `callOptions`: MCP request options of the client's tools/call (e.g. a longer `timeout`).
  const call = async (name, args = {}, callOptions = undefined) =>
    client.callTool({ name, arguments: args }, undefined, callOptions);
  return {
    client,
    fundkit,
    app: fundkit.fundkit,
    call,
    cards,
    messages,
    close: async () => {
      await client.close();
      await fundkit.close();
    },
  };
}
