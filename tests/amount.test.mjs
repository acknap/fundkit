import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { parseAmount, formatUnits } from '../src/amount.mjs';

function code(fn) {
  try {
    fn();
  } catch (error) {
    assert.equal(typeof error.message, 'string');
    assert.ok(error.message.length > 0);
    return error.code;
  }
  return 'NO_ERROR';
}

test('"2" converts exactly to token units on each network', () => {
  assert.equal(parseAmount('2', NETWORKS.bsc.decimals), 2n * 10n ** 18n);
  assert.equal(parseAmount('2', NETWORKS.arbitrum.decimals), 2_000_000n);
  assert.equal(parseAmount('0.123456', 6), 123_456n);
  assert.equal(parseAmount('10.5', 18), 105n * 10n ** 17n);
  assert.equal(parseAmount('0.000000000000000001', 18), 1n);
});

test('more decimals than the token allows is refused, never rounded', () => {
  assert.equal(
    code(() => parseAmount('0.1234567', NETWORKS.arbitrum.decimals)),
    'AMOUNT_TOO_PRECISE',
  );
  assert.equal(
    code(() => parseAmount('1.0000000', 6)),
    'AMOUNT_TOO_PRECISE',
  );
});

test('malformed or non-positive amounts are refused', () => {
  for (const bad of [
    '0',
    '0.0',
    '-1',
    '1e3',
    ' 2',
    '2 ',
    '',
    '.5',
    '5.',
    '1,5',
    '+2',
    '0x10',
    'abc',
    2,
    null,
  ]) {
    assert.equal(
      code(() => parseAmount(bad, 18)),
      bad === '0' || bad === '0.0' ? 'AMOUNT_NOT_POSITIVE' : 'AMOUNT_INVALID',
      String(bad),
    );
  }
});

test('formatUnits gives the shortest exact decimal', () => {
  assert.equal(formatUnits(2n * 10n ** 18n, 18), '2');
  assert.equal(formatUnits(2_500_000n, 6), '2.5');
  assert.equal(formatUnits(1n, 6), '0.000001');
  assert.equal(formatUnits(0n, 6), '0');
});
