// Exact decimal amounts and their conversion to token units. Nothing is ever rounded.

import { hold } from './errors.mjs';

const DECIMAL = /^(\d+)(?:\.(\d+))?$/;

/**
 * Convert the owner's decimal amount ("2", "10.5") to token units for a token with `decimals`.
 * Refuses anything but a plain positive decimal string (AMOUNT_INVALID, AMOUNT_NOT_POSITIVE) and
 * a non-zero digit beyond the token's decimals (AMOUNT_TOO_PRECISE). Trailing zeros are not
 * precision: "0.0000010" on a 6-decimal token is exactly 0.000001.
 */
export function parseAmount(text, decimals) {
  const match = typeof text === 'string' ? DECIMAL.exec(text) : null;
  if (!match) {
    throw hold(
      'AMOUNT_INVALID',
      `the amount ${JSON.stringify(text ?? null)} is not a plain decimal number such as "2" or "10.5"`,
    );
  }
  const [, whole, written = ''] = match;
  const fraction = written.replace(/0+$/, '');
  if (fraction.length > decimals) {
    throw hold(
      'AMOUNT_TOO_PRECISE',
      `the amount ${text} has a non-zero digit at decimal place ${fraction.length}; this token allows at most ${decimals}`,
    );
  }
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0');
  if (units <= 0n) throw hold('AMOUNT_NOT_POSITIVE', 'the amount must be greater than zero');
  return units;
}

/** Token units back to the shortest exact decimal string. */
export function formatUnits(units, decimals) {
  const scale = 10n ** BigInt(decimals);
  const sign = units < 0n ? '-' : '';
  const absolute = units < 0n ? -units : units;
  const fraction = (absolute % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${sign}${absolute / scale}${fraction ? `.${fraction}` : ''}`;
}

/**
 * Compare two exact nonnegative decimal strings ("2", "0.5000…"): -1, 0 or 1. Both are scaled to
 * the longer of their two fractional parts, so any number of fractional digits compares exactly.
 */
export function compareDecimal(a, b) {
  const [aWhole, aFraction = ''] = a.split('.');
  const [bWhole, bFraction = ''] = b.split('.');
  const scale = Math.max(aFraction.length, bFraction.length);
  const left = BigInt(aWhole + aFraction.padEnd(scale, '0'));
  const right = BigInt(bWhole + bFraction.padEnd(scale, '0'));
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * `a` minus `b` for exact nonnegative decimal strings, as the shortest exact decimal string; never below
 * zero ("0" when `b` is larger).
 */
export function subtractDecimal(a, b) {
  const [aWhole, aFraction = ''] = a.split('.');
  const [bWhole, bFraction = ''] = b.split('.');
  const scale = Math.max(aFraction.length, bFraction.length);
  const difference =
    BigInt(aWhole + aFraction.padEnd(scale, '0')) - BigInt(bWhole + bFraction.padEnd(scale, '0'));
  return formatUnits(difference > 0n ? difference : 0n, scale);
}
