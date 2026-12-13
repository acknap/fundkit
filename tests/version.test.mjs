// The project's version: package.json, both places in package-lock.json, and the serverInfo the MCP server
// reports on initialize all state the same version.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Follow-ups after slice 2, decision 17; Phase C, decision 11: 0.2.0; spec "Hyperliquid and Aster in fundkit" v2,
// decision 24: one minor step from the base branch, 0.3.0.
const EXPECTED_VERSION = '0.3.0';

const BIN = fileURLToPath(new URL('../bin/fundkit.mjs', import.meta.url));
const readJson = (name) => JSON.parse(fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'));

test('package.json and package-lock.json state the project version', () => {
  assert.equal(readJson('package.json').version, EXPECTED_VERSION);
  const lock = readJson('package-lock.json');
  assert.equal(lock.version, EXPECTED_VERSION);
  assert.equal(lock.packages[''].version, EXPECTED_VERSION);
});

test('fundkit mcp reports the project version in serverInfo on initialize', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-version-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN, 'mcp'],
    env: { PATH: process.env.PATH, HOME: os.homedir(), FUNDKIT_STATE_DIR: stateDir },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'fundkit-test', version: '0.0.0' });
  await client.connect(transport);
  t.after(() => client.close());
  assert.deepEqual(client.getServerVersion(), { name: 'fundkit', version: EXPECTED_VERSION });
});
