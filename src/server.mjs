// The MCP server: one McpServer with fundkit's six tools, and the in-memory state behind them.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CredentialSession } from './credentials/session.mjs';
import { registerCredentialTools } from './credentials/tools.mjs';
import { createLogger } from './log.mjs';

export const SERVER_INFO = Object.freeze({ name: 'fundkit', version: '0.3.0' });

/**
 * A new MCP server with every fundkit tool registered. Options (all injectable for tests):
 * - env: environment (FUNDKIT_* variables); default process.env
 * - startSigner: (dopplerToken) => Promise<signer>; null disables the signer
 * - write: where log lines go; default stderr
 * The returned McpServer carries the state as `.fundkit` ({credentials, log}).
 */
export function createFundkitServer(options = {}) {
  const env = options.env ?? process.env;
  let credentials = null;
  const log = createLogger({ write: options.write, secrets: () => credentials?.values() ?? [] });
  credentials = new CredentialSession({
    env,
    startSigner: options.startSigner === undefined ? null : options.startSigner,
    log,
  });
  const server = new McpServer(SERVER_INFO);
  registerCredentialTools(server, credentials);
  const close = server.close.bind(server);
  server.close = async () => {
    await credentials.close();
    await close();
  };
  server.fundkit = { credentials, log, env };
  return server;
}
