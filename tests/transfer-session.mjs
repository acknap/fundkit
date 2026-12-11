// An MCP session for the transfer tools (Phase B): a fundkit server whose exchange clients are given (real
// pinned ccxt clients on a local transport, tests/wired.mjs), exchange keys from a fake Doppler, and a fake
// signer (transfers never sign). `stateDir` lets a second session reopen the same journal (an MCP restart).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  body,
  connect,
  deliverSecret,
  FAKE_KEYS,
  privateDir,
  startFakeDoppler,
  testToken,
} from './helpers.mjs';

export async function transferSession(
  t,
  { clients, stateDir = null, exchanges = Object.keys(clients), logs = [] },
) {
  const token = testToken();
  const doppler = await startFakeDoppler({ token, secrets: FAKE_KEYS });
  const dir = stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-transfer-session-'));
  const session = await connect({
    env: { FUNDKIT_DOPPLER_API: doppler.url, FUNDKIT_STATE_DIR: dir },
    startSigner: async () => ({ address: '0x0000000000000000000000000000000000000001', close() {} }),
    makeExchangeClient: async (exchange) => clients[exchange],
    write: (line) => logs.push(line),
  });
  t.after(async () => {
    await session.close();
    await doppler.close();
  });
  const call = async (name, args) => body(await session.call(name, args));
  if (exchanges.length > 0) {
    const started = await call('fundkit_credentials', { provider: 'doppler', exchanges });
    const ready = await call('fundkit_secret_submit', {
      stepId: started.secretStep.stepId,
      file: deliverSecret(privateDir(), token),
    });
    assert.equal(ready.status, 'ready', JSON.stringify(ready));
  }
  return { session, call, stateDir: dir, doppler, logs };
}
