// Exchange API credentials entered by hand: the fields of one exchange, their labels, and the
// checks a value must pass. Nothing here ever accepts a wallet private key or a seed phrase.

import crypto from 'node:crypto';
import { keccak256 } from 'viem';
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

const isHexByte = (b) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);
const isLetter = (b) => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
const isDigit = (b) => b >= 0x30 && b <= 0x39;
const isVisibleAscii = (b) => b >= 0x21 && b <= 0x7e;
// Base58 (Bitcoin alphabet): digits 1-9, letters without 0, O, I, l.
const isBase58 = (b) =>
  (b >= 0x31 && b <= 0x39) ||
  (b >= 0x41 && b <= 0x5a && b !== 0x49 && b !== 0x4f) ||
  (b >= 0x61 && b <= 0x7a && b !== 0x6c);

const isAlphanumeric = (b) => isLetter(b) || isDigit(b);

/**
 * Contiguous hex digits refused as a private key. A 32-byte key is 64 hex digits; the threshold is
 * 60 so that a key pasted with a few digits missing (63 or 62 digits, a truncated copy) is still
 * refused. Binance's documented HMAC key and secret are 64 letters and digits of mixed case, not hex
 * (a random one holds a 60-digit hex run with probability below (22/62)^60); Bybit keys are 18 and
 * secrets 36 letters and digits; a Doppler Service Token's tail is 40 to 44 characters. A value that
 * is exactly 64 hex digits and nothing else (Gate's API v4 secret, observed live; reportedly
 * Bitget's) is judged by hotWalletKey instead. Hex split into groups (spaces, dashes) or other
 * encodings (base64) are still not detected (docs/secrets.md, section "Secrets (Doppler)").
 */
const KEY_HEX_DIGITS = 60;
/** The shortest BIP-39 seed phrase, in words; any longer run contains one. */
const SEED_WORDS = 12;

/**
 * A run of 60 or more contiguous hex digits anywhere in the value: a raw private key, however it
 * is wrapped (`0x…`, quotes, `NAME=…`, JSON, whitespace, other text around it). Binance and Bybit
 * API keys and secrets never contain one (see docs/secrets.md, section "Secrets (Doppler)").
 */
function hasHexKeyRun(bytes) {
  let run = 0;
  for (const b of bytes) {
    run = isHexByte(b) ? run + 1 : 0;
    if (run >= KEY_HEX_DIGITS) return true;
  }
  return false;
}

/**
 * Twelve or more consecutive words of ASCII letters (any case) anywhere in the value, separated by
 * anything that is neither a letter nor a digit (spaces, newlines, commas, quotes, brackets): the
 * shape of a BIP-39 seed phrase (12, 15, 18, 21 or 24 words), however it is wrapped. A token that
 * holds a digit breaks the run. API keys and secrets are one alphanumeric word.
 */
function hasSeedPhraseRun(bytes) {
  let words = 0;
  let token = 0;
  let letters = true;
  const endToken = () => {
    if (token > 0) words = letters ? words + 1 : 0;
    token = 0;
    letters = true;
  };
  for (const b of bytes) {
    if (isAlphanumeric(b)) {
      token += 1;
      if (isDigit(b)) letters = false;
    } else {
      endToken();
    }
    if (words >= SEED_WORDS) return true;
  }
  endToken();
  return words >= SEED_WORDS;
}

/**
 * A BIP-32 extended private key anywhere in the value: [tuvxyz]prv followed by at least 100
 * base58 characters.
 */
function hasExtendedPrivateKey(bytes) {
  for (let i = 0; i + 104 <= bytes.length; i += 1) {
    if (![0x74, 0x75, 0x76, 0x78, 0x79, 0x7a].includes(bytes[i])) continue;
    if (bytes[i + 1] !== 0x70 || bytes[i + 2] !== 0x72 || bytes[i + 3] !== 0x76) continue;
    let run = 0;
    while (i + 4 + run < bytes.length && isBase58(bytes[i + 4 + run])) run += 1;
    if (run >= 100) return true;
  }
  return false;
}

/** A PEM private key block anywhere in the value. */
function isPemPrivateKey(bytes) {
  const begin = bytes.indexOf('-----BEGIN ');
  return begin >= 0 && bytes.indexOf('PRIVATE KEY-----', begin) >= 0;
}

/** Exactly 64 hex digits (either case) and nothing else: no `0x`, whitespace, quotes or other bytes. */
function isBare64Hex(bytes) {
  return bytes.length === 64 && bytes.every(isHexByte);
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** secp256k1's group order n, big-endian: a private key is 1 to n - 1. */
const CURVE_ORDER = Buffer.from('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141', 'hex');
const ZERO_KEY = Buffer.alloc(32);

const nibble = (b) => (b <= 0x39 ? b - 0x30 : (b | 0x20) - 0x61 + 10);

/**
 * Whether `bytes` (exactly 64 hex digits) may be the key of `hotWallet`, the address the signer
 * reports for the key it loaded (public data; the intake never sees the key). Without a usable
 * address the answer is yes (fail closed). A value that is not a secp256k1 private key (0, or the
 * group order or above) is no wallet key. Otherwise the value, read as a private key, derives an
 * address that is compared with `hotWallet` case-insensitively; a derivation that fails is a yes.
 * The key is decoded from the bytes into a buffer that is zeroed afterwards, never into a string.
 */
function hotWalletKey(bytes, hotWallet) {
  if (typeof hotWallet !== 'string' || !ADDRESS.test(hotWallet)) return true;
  const key = Buffer.alloc(32);
  try {
    for (let i = 0; i < 32; i += 1) key[i] = (nibble(bytes[2 * i]) << 4) | nibble(bytes[2 * i + 1]);
    if (key.equals(ZERO_KEY) || Buffer.compare(key, CURVE_ORDER) >= 0) return false;
    let publicKey;
    try {
      const ecdh = crypto.createECDH('secp256k1');
      ecdh.setPrivateKey(key);
      publicKey = ecdh.getPublicKey();
    } catch {
      return true;
    }
    const derived = `0x${keccak256(publicKey.subarray(1)).slice(-40)}`;
    return derived === hotWallet.toLowerCase();
  } finally {
    key.fill(0);
  }
}

const KEY_REFUSAL = 'this contains what looks like a wallet private key, which fundkit never takes';

/**
 * Why the raw `bytes` hold wallet-key material (a seed phrase or a private key) anywhere, or null.
 * Used on every private card before the value is decoded: fundkit never takes a wallet secret
 * there, whatever wraps it. A value of exactly 64 hex digits and nothing else is refused only when
 * it is the key of `hotWallet` (the signer's address), and always when that address is not given.
 */
export function walletSecretProblem(bytes, { hotWallet = null } = {}) {
  if (hasSeedPhraseRun(bytes)) {
    return 'this contains what looks like a wallet seed phrase, which fundkit never takes';
  }
  if (isBare64Hex(bytes)) return hotWalletKey(bytes, hotWallet) ? KEY_REFUSAL : null;
  if (hasHexKeyRun(bytes) || hasExtendedPrivateKey(bytes) || isPemPrivateKey(bytes)) return KEY_REFUSAL;
  return null;
}

/**
 * Why the raw `bytes` cannot be this field, or null when they can. API keys and secrets are one
 * visible ASCII word of 8 to 512 characters, an API passphrase one of 4 to 512; a wallet secret is
 * refused for every field (`hotWallet`: see walletSecretProblem).
 */
export function fieldBytesProblem(field, bytes, { hotWallet = null } = {}) {
  if (bytes.length === 0) return 'the value is empty';
  const wallet = walletSecretProblem(bytes, { hotWallet });
  if (wallet) return wallet;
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
