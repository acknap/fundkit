import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameHash } from '../src/venues/common.mjs';

const HASH = `0x${'ab'.repeat(32)}`;

test('sameHash: case-insensitive, with an optional 0x prefix on either side', () => {
  assert.equal(sameHash(HASH, HASH), true);
  assert.equal(sameHash(HASH.toUpperCase().replace('0X', '0x'), HASH), true);
  assert.equal(sameHash(HASH.slice(2), HASH), true, 'exchange value without 0x');
  assert.equal(sameHash(HASH, HASH.slice(2)), true, 'our value without 0x');
  assert.equal(sameHash(`0X${HASH.slice(2).toUpperCase()}`, HASH), true);
  assert.equal(sameHash(` ${HASH.slice(2)} `, HASH), true);
  assert.equal(sameHash(`0x${'cd'.repeat(32)}`, HASH), false);
  assert.equal(sameHash('', HASH), false);
  assert.equal(sameHash('0x', '0x'), false);
  assert.equal(sameHash(undefined, HASH), false);
  assert.equal(sameHash(null, null), false);
});
