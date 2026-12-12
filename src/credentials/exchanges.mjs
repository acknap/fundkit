// The exchanges fundkit tops up, and the Doppler names of their API credentials.
//
// One Doppler config holds one account per exchange, under <EXCHANGE>_APIKEY and
// <EXCHANGE>_SECRET; an exchange whose API keys carry a passphrase (OKX, Bitget, KuCoin: ccxt's
// `password`) also under <EXCHANGE>_PASSWORD.

export const EXCHANGES = Object.freeze({
  binance: Object.freeze({ label: 'Binance', passphrase: false }),
  bybit: Object.freeze({ label: 'Bybit', passphrase: false }),
  okx: Object.freeze({ label: 'OKX', passphrase: true }),
  gate: Object.freeze({ label: 'Gate', passphrase: false }),
  bitget: Object.freeze({ label: 'Bitget', passphrase: true }),
  kucoin: Object.freeze({ label: 'KuCoin', passphrase: true }),
  mexc: Object.freeze({ label: 'MEXC', passphrase: false }),
  whitebit: Object.freeze({ label: 'WhiteBIT', passphrase: false }),
});

/** The exchange ids in a sentence: "binance, bybit, ... or whitebit". */
export const EXCHANGE_CHOICES = `${Object.keys(EXCHANGES).slice(0, -1).join(', ')} or ${Object.keys(EXCHANGES).at(-1)}`;

/** The Doppler name of the hot-wallet key. Only the signer process ever requests it. */
export const WALLET_KEY_SECRET = 'HOT_WALLET_PRIVATE_KEY';
/**
 * The Doppler name of the hot wallet's 0x address (optional). Only the signer requests it, with the
 * key, and refuses to sign when it is present (even empty) and differs from the address derived from the key.
 */
export const WALLET_ADDRESS_SECRET = 'HOT_WALLET_EVM_ADDRESS';

/** The ccxt id for a user-supplied exchange name ("Binance", "binance.com"), or null. */
export function normalizeExchange(name) {
  if (typeof name !== 'string') return null;
  const key = name
    .trim()
    .toLowerCase()
    .replace(/\.com$/, '');
  return Object.hasOwn(EXCHANGES, key) ? key : null;
}

/** A de-duplicated list of supported exchanges (at least one), or null. */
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

/** Whether the exchange's API keys carry a passphrase (ccxt `password`). */
export function needsPassphrase(exchange) {
  return EXCHANGES[exchange].passphrase === true;
}

/** The Doppler names of an exchange: key, secret and, where the exchange has one, passphrase. */
export function dopplerNames(exchange) {
  const prefix = exchange.toUpperCase();
  return [
    `${prefix}_APIKEY`,
    `${prefix}_SECRET`,
    ...(needsPassphrase(exchange) ? [`${prefix}_PASSWORD`] : []),
  ];
}
