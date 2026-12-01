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

// Every check below reads the raw bytes of a delivered value; none decodes them into a string,
// so a refused value never exists as a JS string (which could not be wiped).

const isHexByte = (b) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);
const isLetter = (b) => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
const isDigit = (b) => b >= 0x30 && b <= 0x39;
const isSpace = (b) => b === 0x20 || (b >= 0x09 && b <= 0x0d);
const isVisibleAscii = (b) => b >= 0x21 && b <= 0x7e;
// Base58 (Bitcoin alphabet): digits 1-9, letters without 0, O, I, l.
const isBase58 = (b) =>
  (b >= 0x31 && b <= 0x39) ||
  (b >= 0x41 && b <= 0x5a && b !== 0x49 && b !== 0x4f) ||
  (b >= 0x61 && b <= 0x7a && b !== 0x6c);

function trimmedRange(bytes) {
  let start = 0;
  let end = bytes.length;
  while (start < end && isSpace(bytes[start])) start += 1;
  while (end > start && isSpace(bytes[end - 1])) end -= 1;
  return [start, end];
}

/** A raw 32-byte private key, with or without 0x: 64 hex digits only. */
function isHexPrivateKey(bytes, start, end) {
  let from = start;
  if (end - from === 66 && bytes[from] === 0x30 && (bytes[from + 1] === 0x78 || bytes[from + 1] === 0x58)) {
    from += 2;
  }
  if (end - from !== 64) return false;
  for (let i = from; i < end; i += 1) if (!isHexByte(bytes[i])) return false;
  return true;
}

/** 12 to 24 words of ASCII letters separated by whitespace (a BIP-39 seed phrase shape). */
function isMnemonic(bytes, start, end) {
  let words = 0;
  let inWord = false;
  for (let i = start; i < end; i += 1) {
    const b = bytes[i];
    if (isLetter(b)) {
      if (!inWord) words += 1;
      inWord = true;
    } else if (isSpace(b)) {
      inWord = false;
    } else {
      return false;
    }
  }
  return words >= 12 && words <= 24;
}

/** A BIP-32 extended private key: [tuvxyz]prv followed by at least 100 base58 characters. */
function isExtendedPrivateKey(bytes, start, end) {
  if (end - start < 104) return false;
  if (![0x74, 0x75, 0x76, 0x78, 0x79, 0x7a].includes(bytes[start])) return false;
  if (bytes[start + 1] !== 0x70 || bytes[start + 2] !== 0x72 || bytes[start + 3] !== 0x76) return false;
  for (let i = start + 4; i < end; i += 1) if (!isBase58(bytes[i])) return false;
  return true;
}

/** A PEM private key block anywhere in the value. */
function isPemPrivateKey(bytes) {
  const begin = bytes.indexOf('-----BEGIN ');
  return begin >= 0 && bytes.indexOf('PRIVATE KEY-----', begin) >= 0;
}

/**
 * Why the raw `bytes` look like a wallet secret (seed phrase or private key), or null. Used on
 * every private card before the value is decoded: fundkit never takes a wallet secret there.
 */
export function walletSecretProblem(bytes) {
  const [start, end] = trimmedRange(bytes);
  if (isMnemonic(bytes, start, end)) return 'this looks like a wallet seed phrase, which fundkit never takes';
  if (
    isHexPrivateKey(bytes, start, end) ||
    isExtendedPrivateKey(bytes, start, end) ||
    isPemPrivateKey(bytes)
  ) {
    return 'this looks like a wallet private key, which fundkit never takes';
  }
  return null;
}

/**
 * Why the raw `bytes` cannot be this field, or null when they can. API keys and secrets are one
 * visible ASCII word of 8 to 512 characters; a wallet secret is refused for every field.
 */
export function fieldBytesProblem(field, bytes) {
  if (bytes.length === 0) return 'the value is empty';
  const wallet = walletSecretProblem(bytes);
  if (wallet) return wallet;
  if (bytes.length < MIN_KEY_LENGTH || bytes.length > MAX_KEY_LENGTH || !bytes.every(isVisibleAscii)) {
    return `an API ${field === 'apiKey' ? 'key' : 'secret'} is one word of 8 to 512 visible ASCII characters`;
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
