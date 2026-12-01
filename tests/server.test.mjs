// Criterion 9 (automated part): `bin/fundkit.mjs mcp` serves exactly the six tools over stdio.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const BIN = fileURLToPath(new URL('../bin/fundkit.mjs', import.meta.url));

test('fundkit mcp over stdio lists exactly the six tools', async (t) => {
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
    'fundkit_credentials',
    'fundkit_secret_cancel',
    'fundkit_secret_submit',
    'topup_confirm',
    'topup_prepare',
    'topup_status',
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
