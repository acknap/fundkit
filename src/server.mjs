// The MCP server: one McpServer with fundkit's twelve tools, and the in-memory state behind them.

import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createChain } from './chain.mjs';
import { isWalletExchange } from './credentials/exchanges.mjs';
import { CredentialSession } from './credentials/session.mjs';
import { registerCredentialTools } from './credentials/tools.mjs';
import { defaultStateDir, Journal } from './journal.mjs';
import { createLogger } from './log.mjs';
import { startSigner } from './signer/client.mjs';
import { registerTopupTools } from './tools/register.mjs';
import { createTransferTools, registerTransferTools } from './tools/transfer.mjs';
import { createTopupTools } from './tools/topup.mjs';
import { createWithdrawTools, registerWithdrawTools } from './tools/withdraw.mjs';
import { createTransferAdapter } from './transfers/index.mjs';
import { createWithdrawalAdapter } from './withdrawals/index.mjs';
import { ccxtClient, createVenue } from './venues/index.mjs';

export const SERVER_INFO = Object.freeze({ name: 'fundkit', version: '0.2.0' });

export const TOOL_NAMES = Object.freeze([
  'topup_prepare',
  'topup_confirm',
  'topup_status',
  'fundkit_credentials',
  'fundkit_secret_submit',
  'fundkit_secret_cancel',
  'exchange_balances',
  'exchange_transfer',
  'exchange_transfer_status',
  'withdraw_prepare',
  'withdraw_confirm',
  'withdraw_status',
]);

/**
 * A new MCP server with every fundkit tool registered. Options (all injectable for tests):
 * - env: environment (FUNDKIT_* variables); default process.env
 * - startSigner: (dopplerToken) => Promise<signer>; default: the signer child process
 * - makeExchangeClient: (exchange, {apiKey, secret, password?}) => ccxt-like client; default: ccxt. Called
 *   once per exchange per session (again only when that exchange's credentials change).
 * - now: () => milliseconds, for plan expiry; default Date.now
 * - write: where log lines go; default stderr
 * - walletLockWaitMs: how long a confirm waits for the wallet+chain lock; default 30 s
 * - makeChain: (network) => chain (src/chain.mjs shape); default createChain with `env` (tests answer HyperEVM)
 * - fetch: the HTTP fetch of the Circle API reads (Hyperliquid CCTP); default globalThis.fetch
 * - asterStepWaitMs: how long topup_confirm waits for step 1's receipt of an Aster top-up; default 90 s
 * The returned McpServer carries the state as `.fundkit` ({credentials, journal, log, env}).
 */
export function createFundkitServer(options = {}) {
  const env = options.env ?? process.env;
  const makeChain = options.makeChain ?? ((network) => createChain(network, { env }));
  let credentials = null;
  const log = createLogger({ write: options.write, secrets: () => credentials?.values() ?? [] });
  const launchSigner =
    options.startSigner === undefined ? (token) => startSigner(token, { env, log }) : options.startSigner;
  credentials = new CredentialSession({ env, startSigner: launchSigner, log });
  const server = new McpServer(SERVER_INFO);
  const journal = new Journal(options.stateDir ?? defaultStateDir(env));
  const makeExchangeClient = options.makeExchangeClient ?? ccxtClient;
  // One exchange client per exchange for the session, rebuilt only when its credentials change.
  const exchangeClients = new Map();
  const clientFor = async (exchange, keys) => {
    // A wallet exchange's client carries no credential (its requests are signed by the signer): one per wallet.
    const material = isWalletExchange(exchange)
      ? `wallet\0${keys.wallet}\0${keys.apiWallet ?? ''}`
      : `${keys.apiKey}\0${keys.secret}\0${keys.password ?? ''}`;
    const id = crypto.createHash('sha256').update(material).digest('hex');
    const known = exchangeClients.get(exchange);
    if (known?.id === id) return known.client;
    const client = await makeExchangeClient(exchange, keys);
    exchangeClients.set(exchange, { id, client });
    return client;
  };
  /**
   * Spec "Hyperliquid and Aster in fundkit" v2: what a wallet exchange's adapters get besides the client: the exchange
   * wallet's address (and the Aster API wallet's), the running signer (which holds every key), and the chains.
   */
  const walletOf = (exchange, keys) =>
    isWalletExchange(exchange)
      ? {
          address: keys.wallet,
          apiWallet: keys.apiWallet ?? null,
          signer: () => credentials.ensureSigner(),
          makeChain,
          fetch: options.fetch ?? globalThis.fetch,
          env,
          now: options.now ?? Date.now,
        }
      : undefined;
  const transfers = createTransferTools({
    credentials,
    journal,
    adapterFor: async (exchange, keys) =>
      createTransferAdapter(exchange, await clientFor(exchange, keys), walletOf(exchange, keys)),
    log,
    now: options.now ?? Date.now,
  });
  const tools = createTopupTools({
    server,
    credentials,
    journal,
    makeVenue: async (exchange, keys) =>
      createVenue(exchange, await clientFor(exchange, keys), {
        detectMode: true,
        wallet: walletOf(exchange, keys),
      }),
    makeChain,
    now: options.now ?? Date.now,
    log,
    planThen: transfers.planThen,
    afterCredit: transfers.afterCredit,
    ...(options.walletLockWaitMs === undefined ? {} : { walletLockWaitMs: options.walletLockWaitMs }),
    ...(options.asterStepWaitMs === undefined ? {} : { asterStepWaitMs: options.asterStepWaitMs }),
  });
  registerTopupTools(server, tools);
  registerCredentialTools(server, credentials);
  registerTransferTools(server, transfers);
  const withdrawals = createWithdrawTools({
    server,
    credentials,
    journal,
    adapterFor: async (exchange, keys) =>
      createWithdrawalAdapter(exchange, await clientFor(exchange, keys), walletOf(exchange, keys)),
    makeChain,
    log,
    now: options.now ?? Date.now,
  });
  registerWithdrawTools(server, withdrawals);
  const close = server.close.bind(server);
  server.close = async () => {
    exchangeClients.clear();
    await credentials.close();
    await close();
  };
  server.fundkit = { credentials, journal, log, env };
  return server;
}
