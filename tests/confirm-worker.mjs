// A child process for tests/lock.test.mjs: its own fundkit server (connected in memory to an MCP
// client that approves the card after `delayMs`), sharing the parent's state directory, chains and
// fake Doppler. It connects the Doppler token through the real card flow, confirms one plan and
// prints the topup_confirm answer as one JSON line.

import { fakeBinanceClient, fakeBybitClient } from './fakes.mjs';
import { body, connect, deliverSecret, privateDir } from './helpers.mjs';

const { env, token, planId, delayMs } = JSON.parse(process.argv[2]);
// Never reach a real Doppler or a public RPC: every endpoint must be a loopback test server.
for (const name of ['FUNDKIT_DOPPLER_API', 'FUNDKIT_RPC_BSC', 'FUNDKIT_RPC_ARBITRUM', 'FUNDKIT_STATE_DIR']) {
  if (typeof env?.[name] !== 'string') throw new Error(`confirm worker: ${name} is not set`);
}
for (const name of ['FUNDKIT_DOPPLER_API', 'FUNDKIT_RPC_BSC', 'FUNDKIT_RPC_ARBITRUM']) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(env[name])) {
    throw new Error(`confirm worker: ${name} is not loopback`);
  }
}
const clients = { binance: fakeBinanceClient(), bybit: fakeBybitClient() };
const session = await connect(
  { env, makeExchangeClient: async (exchange) => clients[exchange], write: () => {} },
  {
    elicit: async () => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return { action: 'accept', content: { decision: 'approve' } };
    },
  },
);
const started = body(
  await session.call('fundkit_credentials', { provider: 'doppler', exchanges: ['binance', 'bybit'] }),
);
const ready = body(
  await session.call('fundkit_secret_submit', {
    stepId: started.secretStep.stepId,
    file: deliverSecret(privateDir(), token),
  }),
);
if (ready.status !== 'ready') throw new Error(`credentials not ready: ${JSON.stringify(ready)}`);
// Start both processes' confirms as close together as possible.
const at = Number(process.argv[3]);
while (Date.now() < at) await new Promise((resolve) => setTimeout(resolve, 1));
const answer = body(await session.call('topup_confirm', { planId }));
process.stdout.write(`${JSON.stringify(answer)}\n`);
await session.close();
