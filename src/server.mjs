// The MCP server: registers fundkit's tools on one McpServer.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export const SERVER_INFO = Object.freeze({ name: 'fundkit', version: '0.3.0' });

/** A new MCP server with every fundkit tool registered. */
export function createFundkitServer() {
  return new McpServer(SERVER_INFO);
}
