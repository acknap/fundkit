#!/usr/bin/env node
// fundkit command line: `fundkit mcp` starts the MCP server over stdio; `fundkit inspect <planId>`
// prints a read-only report of one journal record (src/inspect.mjs); `fundkit inspect <transferId>`
// does the same for a transfer record (Phase B), and `fundkit inspect <withdrawalId>` for a withdrawal
// record (Phase C).

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { inspectPlan, inspectTransferId, inspectWithdrawalId } from '../src/inspect.mjs';
import { defaultStateDir } from '../src/journal.mjs';
import { createFundkitServer } from '../src/server.mjs';

const USAGE = 'usage: fundkit mcp | fundkit inspect <planId | transferId | withdrawalId>';
/** How long a shutdown may take before the process exits regardless. */
const SHUTDOWN_MS = 4000;

async function main(argv) {
  if (argv[0] === 'inspect' && argv.length === 2) {
    const inspect = argv[1].startsWith('tr-')
      ? inspectTransferId
      : argv[1].startsWith('wd-')
        ? inspectWithdrawalId
        : inspectPlan;
    const { code, report } = await inspect(defaultStateDir(), argv[1]);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return code;
  }
  if (argv[0] !== 'mcp') {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const fundkit = createFundkitServer();
  // When the client goes away without a signal, stdin reaches end-of-file: stop the signer (it
  // holds the hot-wallet key), forget the credentials and exit, instead of lingering with them.
  let closing = null;
  const shutdown = () => {
    closing ??= (async () => {
      const force = setTimeout(() => process.exit(0), SHUTDOWN_MS);
      force.unref();
      try {
        await fundkit.close();
      } catch {
        // Exiting anyway: the signer's stdin closes with this process, and it exits on that.
      }
      process.exit(0);
    })();
  };
  process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown);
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
