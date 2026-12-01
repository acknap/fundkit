// The MCP server: one McpServer with fundkit's six tools, and the in-memory state behind them.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createChain } from './chain.mjs';
import { CredentialSession } from './credentials/session.mjs';
import { registerCredentialTools } from './credentials/tools.mjs';
import { defaultStateDir, Journal } from './journal.mjs';
import { createLogger } from './log.mjs';
import { startSigner } from './signer/client.mjs';
import { registerTopupTools } from './tools/register.mjs';
import { createTopupTools } from './tools/topup.mjs';
import { ccxtClient, createVenue } from './venues/index.mjs';

export const SERVER_INFO = Object.freeze({ name: 'fundkit', version: '0.3.0' });

export const TOOL_NAMES = Object.freeze([
  'topup_prepare',
  'topup_confirm',
  'topup_status',
  'fundkit_credentials',
  'fundkit_secret_submit',
  'fundkit_secret_cancel',
]);

/**
 * A new MCP server with every fundkit tool registered. Options (all injectable for tests):
 * - env: environment (FUNDKIT_* variables); default process.env
 * - startSigner: (dopplerToken) => Promise<signer>; default: the signer child process
 * - makeExchangeClient: (exchange, {apiKey, secret}) => ccxt-like client; default: ccxt
 * - now: () => milliseconds, for plan expiry; default Date.now
 * - write: where log lines go; default stderr
 * The returned McpServer carries the state as `.fundkit` ({credentials, journal, log, env}).
 */
export function createFundkitServer(options = {}) {
  const env = options.env ?? process.env;
  let credentials = null;
  const log = createLogger({ write: options.write, secrets: () => credentials?.values() ?? [] });
  const launchSigner =
    options.startSigner === undefined ? (token) => startSigner(token, { env, log }) : options.startSigner;
  credentials = new CredentialSession({ env, startSigner: launchSigner, log });
  const server = new McpServer(SERVER_INFO);
  const journal = new Journal(options.stateDir ?? defaultStateDir(env));
  const makeExchangeClient = options.makeExchangeClient ?? ccxtClient;
  const tools = createTopupTools({
    server,
    credentials,
    journal,
    makeVenue: async (exchange, keys) => createVenue(exchange, await makeExchangeClient(exchange, keys)),
    makeChain: (network) => createChain(network, { env }),
    now: options.now ?? Date.now,
    log,
  });
  registerTopupTools(server, tools);
  registerCredentialTools(server, credentials);
  const close = server.close.bind(server);
  server.close = async () => {
    await credentials.close();
    await close();
  };
  server.fundkit = { credentials, journal, log, env };
  return server;
}
