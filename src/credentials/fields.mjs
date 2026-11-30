// Exchange API credentials entered by hand: the fields of one exchange, their labels, and the
// checks a value must pass. Nothing here ever accepts a wallet private key or a seed phrase.

import { exchangeLabel } from './exchanges.mjs';

export const FIELDS = Object.freeze({
  apiKey: { label: 'API key' },
  secret: { label: 'API secret' },
});

/** The fields of one exchange, in the order they are asked: API key, then API secret. */
export function manualFields() {
  return ['apiKey', 'secret'];
}

export function fieldLabel(exchange, field) {
  return `${exchangeLabel(exchange)} ${FIELDS[field].label}`;
}

const MIN_KEY_LENGTH = 8;
const MAX_KEY_LENGTH = 512;
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;
// A raw 32-byte private key, with or without 0x. Binance and Bybit keys use the whole
// alphanumeric alphabet, so a 64-character string of hex digits only is never one of them.
const HEX_PRIVATE_KEY = /^(?:0x)?[0-9a-fA-F]{64}$/;
const MNEMONIC = /^[a-z]+(?:\s+[a-z]+){11,23}$/;
const PEM_PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const EXTENDED_PRIVATE_KEY = /^[tuvxyz]prv[1-9A-HJ-NP-Za-km-z]{100,}$/;

/**
 * Why `value` cannot be this field, or null when it can. API keys and secrets are one visible
 * ASCII word. A seed phrase or a private key is refused for every field: an exchange API
 * credential is never one.
 */
export function fieldProblem(field, value) {
  if (typeof value !== 'string' || value.length === 0) return 'the value is empty';
  const trimmed = value.trim();
  if (MNEMONIC.test(trimmed.toLowerCase())) {
    return 'this looks like a wallet seed phrase, which fundkit never takes';
  }
  if (PEM_PRIVATE_KEY.test(value) || EXTENDED_PRIVATE_KEY.test(trimmed) || HEX_PRIVATE_KEY.test(trimmed)) {
    return 'this looks like a wallet private key, which fundkit never takes';
  }
  if (!VISIBLE_ASCII.test(value) || value.length < MIN_KEY_LENGTH || value.length > MAX_KEY_LENGTH) {
    return `an API ${field === 'apiKey' ? 'key' : 'secret'} is one word of 8 to 512 visible ASCII characters`;
  }
  return null;
}
