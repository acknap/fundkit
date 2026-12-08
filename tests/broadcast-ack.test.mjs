// Review round 5, R2-2: a broadcast counts as accepted only when the node's eth_sendRawTransaction
// result is the locally computed transaction hash (case-insensitive). A null, missing, different or
// non-string result is `unknown` with the local hash and the node's answer, never `sent`. On 9dcf021
// the result was discarded, so an empty acknowledgement was journaled and reported as `sent`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { keccak256 } from 'viem';
import { confirm, prepare, world } from './world.mjs';

const OTHER = `0x${'cd'.repeat(32)}`;
const ACKS = {
  null: () => null,
  'result missing': () => undefined,
  'a different hash': () => OTHER,
  'a number': () => 123,
  'an object': (hash) => ({ hash }),
  'the hash without 0x': (hash) => hash.slice(2),
};

test('a broadcast acknowledged with anything but the local transaction hash is unknown, never sent', async (t) => {
  const w = await world(t, { rpcProxy: true });
  const session = await w.open();
  w.proxy.fault = 'ack';
  const violations = [];
  for (const [name, ack] of Object.entries(ACKS)) {
    w.proxy.ack = ack;
    const { planId } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
    const answer = (await confirm(session, planId)).answer;
    const record = JSON.parse(fs.readFileSync(path.join(w.stateDir, 'plans', `${planId}.json`), 'utf8'));
    const problems = [];
    if (answer.status !== 'unknown') problems.push(`status ${JSON.stringify(answer.status)}`);
    if (record.state !== 'unknown') problems.push(`journaled as ${JSON.stringify(record.state)}`);
    if (answer.txHash !== keccak256(record.tx.raw)) problems.push('not the local hash');
    // The node's answer, quoted. viem itself rejects a response without `result` ("Invalid JSON-RPC
    // response: expected an object with a result or error."): unknown, with viem's words.
    const quoted =
      name === 'result missing'
        ? /expected an object with a result/
        : `acknowledged the broadcast with ${JSON.stringify(ack(answer.txHash))} instead of the transaction hash ${answer.txHash}`;
    if (typeof quoted === 'string' ? !answer.message?.includes(quoted) : !quoted.test(answer.message ?? '')) {
      problems.push('the node answer is not quoted');
    }
    if (answer.nothingSent === true) problems.push('nothingSent');
    if (problems.length > 0) violations.push(`${name}: ${problems.join(', ')} ${JSON.stringify(answer)}`);
  }
  assert.deepEqual(violations, []);
  // The node's answer in another letter case is the same hash: sent.
  w.proxy.ack = (hash) => `0x${hash.slice(2).toUpperCase()}`;
  const { planId } = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan;
  const sent = (await confirm(session, planId)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
});
