#!/usr/bin/env node
// fundkit command line: `fundkit mcp` starts the MCP server over stdio.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createFundkitServer } from '../src/server.mjs';

const USAGE = 'usage: fundkit mcp';

async function main(argv) {
  if (argv[0] !== 'mcp') {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const fundkit = createFundkitServer();
  await fundkit.connect(new StdioServerTransport());
  return null;
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== null) process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`fundkit: ${error?.code ?? 'error'}: ${error?.message ?? 'failed'}\n`);
    process.exitCode = 1;
  },
);
