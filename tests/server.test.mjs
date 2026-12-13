// Criterion 9 (automated part): `bin/fundkit.mjs mcp` serves exactly the twelve tools over stdio (six until
// Phase B added exchange_balances, exchange_transfer and exchange_transfer_status; nine until Phase C added
// withdraw_prepare, withdraw_confirm and withdraw_status).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFileSync, spawn } from 'node:child_process';
import readline from 'node:readline';
import {
  body,
  deliverSecret,
  FAKE_KEYS,
  privateDir,
  startFakeDoppler,
  TEST_KEY,
  testToken,
} from './helpers.mjs';

const BIN = fileURLToPath(new URL('../bin/fundkit.mjs', import.meta.url));

test('fundkit mcp over stdio lists exactly the twelve tools', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-server-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN, 'mcp'],
    env: { PATH: process.env.PATH, HOME: os.homedir(), FUNDKIT_STATE_DIR: stateDir },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'fundkit-test', version: '0.0.0' });
  await client.connect(transport);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'exchange_balances',
    'exchange_transfer',
    'exchange_transfer_status',
    'fundkit_credentials',
    'fundkit_secret_cancel',
    'fundkit_secret_submit',
    'topup_confirm',
    'topup_prepare',
    'topup_status',
    'withdraw_confirm',
    'withdraw_prepare',
    'withdraw_status',
  ]);
  for (const tool of tools) assert.ok(tool.description.length > 20, `${tool.name} has a description`);
  assert.equal(client.getServerVersion().name, 'fundkit');
});

test('fundkit without the mcp argument prints its usage and exits 2', async () => {
  const { spawnSync } = await import('node:child_process');
  const run = spawnSync(process.execPath, [BIN], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /usage: fundkit mcp/);
});

// Review round 2, N1: when the client goes away without a signal (stdin reaches end-of-file), the
// MCP process (which holds the Doppler token) stops the signer (which holds the key) and exits.
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(predicate, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

test('fundkit mcp: stdin end-of-file stops the signer and exits the MCP process', async (t) => {
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { ...FAKE_KEYS, HOT_WALLET_PRIVATE_KEY: TEST_KEY },
  });
  t.after(() => doppler.close());
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-server-'));
  const child = spawn(process.execPath, [BIN, 'mcp'], {
    env: {
      PATH: process.env.PATH,
      HOME: os.homedir(),
      FUNDKIT_STATE_DIR: stateDir,
      FUNDKIT_DOPPLER_API: doppler.url,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let signerPid = null;
  t.after(() => {
    for (const pid of [child.pid, signerPid]) if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.stderr.resume();
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  let nextId = 1;
  const rpc = (method, params) => {
    const id = nextId++;
    const answered = new Promise((resolve) => waiting.set(id, resolve));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return answered;
  };
  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'fundkit-test', version: '0.0.0' },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const started = body(
    (
      await rpc('tools/call', {
        name: 'fundkit_credentials',
        arguments: { provider: 'doppler', exchanges: ['binance'] },
      })
    ).result,
  );
  const ready = body(
    (
      await rpc('tools/call', {
        name: 'fundkit_secret_submit',
        arguments: { stepId: started.secretStep.stepId, file: deliverSecret(privateDir(), token) },
      })
    ).result,
  );
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  const children = execFileSync('ps', ['-o', 'pid=', '--ppid', String(child.pid)], { encoding: 'utf8' })
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter(Boolean);
  assert.equal(children.length, 1, `one signer child, got ${JSON.stringify(children)}`);
  [signerPid] = children;

  child.stdin.end();
  assert.ok(await until(() => !alive(signerPid), 5000), 'the signer is gone within 5 s of stdin EOF');
  const outcome = await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
  ]);
  assert.ok(outcome, 'the MCP process exits within 5 s of stdin EOF');
  assert.equal(outcome.code, 0, JSON.stringify(outcome));
  assert.equal(alive(child.pid), false);
});
