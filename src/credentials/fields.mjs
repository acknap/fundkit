// Exchange API credentials entered by hand: the fields of one exchange, their labels, and the
// format a value must have.

import { exchangeLabel, needsPassphrase } from './exchanges.mjs';

export const FIELDS = Object.freeze({
  apiKey: { label: 'API key' },
  secret: { label: 'API secret' },
  password: { label: 'API passphrase' },
});

/**
 * The fields of one exchange, in the order they are asked: API key, API secret, then (OKX, Bitget,
 * KuCoin) the API passphrase.
 */
export function manualFields(exchange) {
  return ['apiKey', 'secret', ...(exchange && needsPassphrase(exchange) ? ['password'] : [])];
}

export function fieldLabel(exchange, field) {
  return `${exchangeLabel(exchange)} ${FIELDS[field].label}`;
}

const MIN_KEY_LENGTH = 8;
const MAX_KEY_LENGTH = 512;
/** An API passphrase is chosen by the owner when the key is created; it may be shorter than a key. */
const MIN_PASSPHRASE_LENGTH = 4;

// Every check below reads the raw bytes of a delivered value; none decodes them into a string,
// so a refused value never exists as a JS string (which could not be wiped).

const isLetter = (b) => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
const isDigit = (b) => b >= 0x30 && b <= 0x39;
const isVisibleAscii = (b) => b >= 0x21 && b <= 0x7e;

/**
 * Why the raw `bytes` cannot be this field, or null when they can. API keys and secrets are one
 * visible ASCII word of 8 to 512 characters, an API passphrase one of 4 to 512. fundkit does not
 * look for wallet secrets in a value (follow-ups, decision 18): only this format is checked.
 */
export function fieldBytesProblem(field, bytes) {
  if (bytes.length === 0) return 'the value is empty';
  const min = field === 'password' ? MIN_PASSPHRASE_LENGTH : MIN_KEY_LENGTH;
  if (bytes.length < min || bytes.length > MAX_KEY_LENGTH || !bytes.every(isVisibleAscii)) {
    const what = { apiKey: 'key', secret: 'secret', password: 'passphrase' }[field] ?? 'secret';
    return `an API ${what} is one word of ${min} to ${MAX_KEY_LENGTH} visible ASCII characters`;
  }
  return null;
}

/**
 * Whether the raw `bytes` have the Doppler Service Token shape (`dp.st.[name.]<40-44
 * alphanumerics>`, the same as SERVICE_TOKEN_PATTERN in doppler.mjs), checked without decoding.
 */
export function isServiceTokenBytes(bytes) {
  const prefix = [0x64, 0x70, 0x2e, 0x73, 0x74, 0x2e]; // "dp.st."
  if (bytes.length < prefix.length || prefix.some((b, i) => bytes[i] !== b)) return false;
  const rest = bytes.subarray(prefix.length);
  const dot = rest.indexOf(0x2e);
  let tail = rest;
  if (dot >= 0) {
    const name = rest.subarray(0, dot);
    const nameByte = (b) => (b >= 0x61 && b <= 0x7a) || isDigit(b) || b === 0x2d || b === 0x5f;
    if (name.length < 2 || name.length > 35 || !name.every(nameByte)) return false;
    tail = rest.subarray(dot + 1);
  }
  return tail.length >= 40 && tail.length <= 44 && tail.every((b) => isLetter(b) || isDigit(b));
}
