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
    code(() => parseAmount('1.0000001', 6)),
    'AMOUNT_TOO_PRECISE',
  );
});

// Repair round 6 (R1-c): trailing zeros are not precision. On ed50302 "0.0000010" on a 6-decimal
// token was refused as AMOUNT_TOO_PRECISE.
test('trailing zeros beyond the token decimals are accepted; any non-zero digit beyond them is refused', () => {
  assert.equal(parseAmount('0.0000010', 6), 1n);
  assert.equal(parseAmount('1.0000000', 6), 1_000_000n);
  assert.equal(parseAmount('2.50000000000000000000000000', 6), 2_500_000n);
  assert.equal(parseAmount('0.0000000000000000010', 18), 1n);
  assert.equal(parseAmount('3.000000000000000000000', 18), 3n * 10n ** 18n);
  for (const [text, decimals] of [
    ['0.0000011', 6],
    ['0.00000100001', 6],
    ['1.0000000000000000001', 18],
    ['0.0000001', 6],
  ]) {
    assert.equal(
      code(() => parseAmount(text, decimals)),
      'AMOUNT_TOO_PRECISE',
      text,
    );
  }
  // Zero stays zero, whatever its trailing zeros.
  assert.equal(
    code(() => parseAmount('0.0000000', 6)),
    'AMOUNT_NOT_POSITIVE',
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

test('compareDecimal: exact at any precision, beyond 36 fractional digits too (review round 3, D7)', async () => {
  const { compareDecimal } = await import('../src/amount.mjs');
  const zeros = (n) => '0'.repeat(n);
  assert.equal(compareDecimal('2', `0.5${zeros(36)}`), 1);
  assert.equal(compareDecimal(`0.5${zeros(36)}`, '2'), -1);
  assert.equal(compareDecimal('2', `2.${zeros(40)}`), 0);
  assert.equal(compareDecimal(`2.${zeros(40)}`, '2'), 0);
  assert.equal(compareDecimal('2', `2.${zeros(36)}1`), -1);
  assert.equal(compareDecimal(`2.${zeros(36)}1`, `2.${zeros(36)}`), 1);
  assert.equal(compareDecimal('2', `1.${'9'.repeat(39)}`), 1);
  assert.equal(compareDecimal(`1.${'9'.repeat(60)}`, `1.${'9'.repeat(59)}`), 1);
  assert.equal(compareDecimal('010.5', '10.50'), 0);
  assert.equal(compareDecimal('0', '0.0'), 0);
});

test('subtractDecimal is exact and never below zero', async () => {
  const { subtractDecimal } = await import('../src/amount.mjs');
  assert.equal(subtractDecimal('40', '5'), '35');
  assert.equal(subtractDecimal('0.3', '0.1'), '0.2');
  assert.equal(subtractDecimal('1.000000000000000001', '1'), '0.000000000000000001');
  assert.equal(subtractDecimal('1', '2.5'), '0');
  assert.equal(subtractDecimal('7', '7.0'), '0');
});
