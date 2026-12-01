// The exchanges this slice tops up, and the Doppler names of their API credentials.
//
// One Doppler config holds one account per exchange, under exactly two names:
// <EXCHANGE>_APIKEY and <EXCHANGE>_SECRET.

export const EXCHANGES = Object.freeze({
  binance: Object.freeze({ label: 'Binance' }),
  bybit: Object.freeze({ label: 'Bybit' }),
});

/** The Doppler name of the hot-wallet key. Only the signer process ever requests it. */
export const WALLET_KEY_SECRET = 'WALLET_PRIVATE_KEY';
/**
 * The Doppler name of the hot wallet's 0x address (optional). Only the signer requests it, with the
 * key, and refuses to sign when it is present (even empty) and differs from the address derived from the key.
 */
export const WALLET_ADDRESS_SECRET = 'WALLET_EVM_ADDRESS';

/** The ccxt id for a user-supplied exchange name ("Binance", "binance.com"), or null. */
export function normalizeExchange(name) {
  if (typeof name !== 'string') return null;
  const key = name
    .trim()
    .toLowerCase()
    .replace(/\.com$/, '');
  return Object.hasOwn(EXCHANGES, key) ? key : null;
}

/** A de-duplicated list of 1..2 supported exchanges, or null. */
export function exchangeList(names) {
  if (!Array.isArray(names) || names.length === 0) return null;
  const list = [];
  for (const name of names) {
    const exchange = normalizeExchange(name);
    if (!exchange) return null;
    if (!list.includes(exchange)) list.push(exchange);
  }
  return list;
}

export function exchangeLabel(exchange) {
  return EXCHANGES[exchange].label;
}

/** The two Doppler names of an exchange. */
export function dopplerNames(exchange) {
  const prefix = exchange.toUpperCase();
  return [`${prefix}_APIKEY`, `${prefix}_SECRET`];
}
