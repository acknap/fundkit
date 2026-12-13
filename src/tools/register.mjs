// Registration of the three top-up tools.

import { z } from 'zod';
import { EXCHANGE_CHOICES } from '../credentials/exchanges.mjs';
import { jsonResult } from '../result.mjs';

export function registerTopupTools(server, tools) {
  server.registerTool(
    'topup_prepare',
    {
      description:
        "Plan a USDT top-up of the owner's own Binance, Bybit, OKX, Gate, Bitget, KuCoin, MEXC or WhiteBIT account " +
        'from the fundkit hot wallet. Reads the ' +
        "deposit address from the exchange account, and the hot wallet's USDT balance, its native coin " +
        '(BNB or ETH) and the network fee on the chosen network (that network only). Returns a plan (expires ' +
        'in 15 minutes) or a hold with the exact reason. Sends nothing.',
      inputSchema: {
        exchange: z.string().describe(EXCHANGE_CHOICES),
        amount: z.string().describe('Exact decimal USDT amount, e.g. "2" or "10.5"'),
        network: z.string().optional().describe('bsc or arbitrum; omit to use the first enabled one'),
        thenToTrading: z
          .boolean()
          .optional()
          .describe(
            'Default true: once the exchange finally credits the deposit, move the credited USDT to its trading ' +
              'account (one automatic transfer, no further card). false: leave it where it was credited.',
          ),
      },
    },
    async (args) => jsonResult(await tools.prepare(args)),
  );
  server.registerTool(
    'topup_confirm',
    {
      description:
        'Open the one confirmation card for a prepared plan. Only if the owner approves it: re-check the plan, ' +
        'sign and broadcast exactly once. Returns the transaction hash and an explorer link. A repeated call ' +
        'returns the first result and never sends again. Call it alone, never in the same batch as other tool ' +
        "calls; the card stays open until the plan's expiresAt.",
      inputSchema: { planId: z.string() },
    },
    // `signal`: aborted when the client cancels this call (or its request times out); a card still
    // open then counts as unanswered (nothing is signed).
    async (args, extra) => jsonResult(await tools.confirm(args, { signal: extra?.signal })),
  );
  server.registerTool(
    'topup_status',
    {
      description:
        "Status of a sent top-up: the on-chain receipt and the exchange's deposit record matched by " +
        'transaction hash: pending, credited (amount; depositLocked while Binance has not unlocked it yet), held ' +
        '(the exchange status text) or failed; `then`: the automatic transfer to the trading account.',
      inputSchema: { planId: z.string() },
    },
    async (args) => jsonResult(await tools.status(args)),
  );
}
