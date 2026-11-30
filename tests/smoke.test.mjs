import { test } from 'node:test';
import assert from 'node:assert/strict';

test('src/server.mjs loads and exports createFundkitServer', async () => {
  const module = await import('../src/server.mjs');
  assert.equal(typeof module.createFundkitServer, 'function');
});
