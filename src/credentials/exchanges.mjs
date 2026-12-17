// The exchanges fundkit tops up, and the Doppler names of their API credentials.
//
// One Doppler config holds one account per exchange, under <EXCHANGE>_APIKEY and
// <EXCHANGE>_SECRET; an exchange whose API keys carry a passphrase (OKX, Bitget, KuCoin: ccxt's
// `password`) also under <EXCHANGE>_PASSWORD.
//
// Hyperliquid and Aster are wallet exchanges (spec "Hyperliquid and Aster in fundkit" v2, decisions 1 to 3): they
// have no API key pair. Each has its own exchange wallet whose key only the signer process reads from Doppler
// (<EXCHANGE>_WALLET_PRIVATE_KEY, with the optional <EXCHANGE>_WALLET_EVM_ADDRESS). Aster needs its API wallet too
// (spec v3: ASTER_API_WALLET_PRIVATE_KEY, with the optional ASTER_API_WALLET_EVM_ADDRESS). The MCP process learns only
// the addresses.

export const EXCHANGES = Object.freeze({
  binance: Object.freeze({ label: 'Binance', passphrase: false }),
  bybit: Object.freeze({ label: 'Bybit', passphrase: false }),
  okx: Object.freeze({ label: 'OKX', passphrase: true }),
  gate: Object.freeze({ label: 'Gate', passphrase: false }),
  bitget: Object.freeze({ label: 'Bitget', passphrase: true }),
  kucoin: Object.freeze({ label: 'KuCoin', passphrase: true }),
  mexc: Object.freeze({ label: 'MEXC', passphrase: false }),
  whitebit: Object.freeze({ label: 'WhiteBIT', passphrase: false }),
  hyperliquid: Object.freeze({ label: 'Hyperliquid', passphrase: false, wallet: true }),
  aster: Object.freeze({ label: 'Aster', passphrase: false, wallet: true }),
});

/** The exchanges whose credentials are an exchange wallet held by the signer (no API key pair). */
export const WALLET_EXCHANGES = Object.freeze(['hyperliquid', 'aster']);

/** Whether `exchange` is a wallet exchange (Hyperliquid, Aster). */
export function isWalletExchange(exchange) {
  return EXCHANGES[exchange]?.wallet === true;
}

/**
 * The Doppler names of the exchange wallets, by signer wallet id (decision 2). `key` is required for the wallet to
 * exist; `address` is optional and, when present, must be the key's address (else every operation of that wallet is
 * refused, WALLET_ADDRESS_MISMATCH). `asterApi` is the Aster API wallet, the only key that signs Aster requests.
 */
export const WALLET_SECRETS = Object.freeze({
  hyperliquid: Object.freeze({
    key: 'HYPERLIQUID_WALLET_PRIVATE_KEY',
    address: 'HYPERLIQUID_WALLET_EVM_ADDRESS',
  }),
  aster: Object.freeze({ key: 'ASTER_WALLET_PRIVATE_KEY', address: 'ASTER_WALLET_EVM_ADDRESS' }),
  asterApi: Object.freeze({ key: 'ASTER_API_WALLET_PRIVATE_KEY', address: 'ASTER_API_WALLET_EVM_ADDRESS' }),
});

/** The signer wallet ids a wallet exchange needs, all of them (spec v3, decision 3): Aster also its API wallet. */
export function walletIds(exchange) {
  return exchange === 'aster' ? ['aster', 'asterApi'] : [exchange];
}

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

/**
 * The Doppler names of an exchange's API credentials: key, secret and, where the exchange has one, passphrase. A
 * wallet exchange has none: its wallet secrets (WALLET_SECRETS) are read by the signer process only.
 */
export function dopplerNames(exchange) {
  if (isWalletExchange(exchange)) return [];
  const prefix = exchange.toUpperCase();
  return [
    `${prefix}_APIKEY`,
    `${prefix}_SECRET`,
    ...(needsPassphrase(exchange) ? [`${prefix}_PASSWORD`] : []),
  ];
}
