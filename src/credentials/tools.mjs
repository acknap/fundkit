// The three credential tools. Their results never contain a secret value.

import { z } from 'zod';
import { jsonResult } from '../result.mjs';

const RESUME = z
  .object({ tool: z.string(), arguments: z.record(z.unknown()).optional() })
  .optional()
  .describe('The fundkit call to repeat once the credentials are ready (from choiceStep).');

export function registerCredentialTools(server, credentials) {
  server.registerTool(
    'fundkit_credentials',
    {
      description:
        "Start connecting exchange API credentials after the operator's choice in choiceStep: provider " +
        '"doppler" (one private card for a Doppler Service Token; also unlocks the hot-wallet signer) or ' +
        '"manual" (private cards for each API key, secret and, for OKX, Bitget and KuCoin, passphrase). Hyperliquid and ' +
        'Aster use an exchange wallet whose key only the signer reads from Doppler: "doppler" only, never a card for a ' +
        'wallet key. Returns the next private card to open.',
      inputSchema: {
        provider: z.enum(['doppler', 'manual']),
        exchanges: z.array(z.string()).min(1).max(10),
        resume: RESUME,
      },
    },
    async (args) => jsonResult(await credentials.start(args)),
  );
  server.registerTool(
    'fundkit_secret_submit',
    {
      description:
        'Hand fundkit the file path a private secret card returned. fundkit reads the file once and deletes ' +
        'it; never read or print the file yourself.',
      inputSchema: { stepId: z.string(), file: z.string() },
    },
    async (args) => jsonResult(await credentials.submit(args)),
  );
  server.registerTool(
    'fundkit_secret_cancel',
    {
      description: 'The private secret card was cancelled, dismissed or timed out.',
      inputSchema: { stepId: z.string() },
    },
    async (args) => jsonResult(credentials.cancel(args)),
  );
}
