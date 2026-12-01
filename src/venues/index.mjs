// Exchange adapters by ccxt id. Each takes an injected ccxt-like client.

import { createBinanceVenue } from './binance.mjs';
import { createBitgetVenue } from './bitget.mjs';
import { createBybitVenue } from './bybit.mjs';
import { createGateVenue } from './gate.mjs';
import { createKucoinVenue } from './kucoin.mjs';
import { createMexcVenue } from './mexc.mjs';
import { createOkxVenue } from './okx.mjs';
import { createWhitebitVenue } from './whitebit.mjs';
import { trackWireTypes } from './wire.mjs';

const FACTORIES = Object.freeze({
  binance: createBinanceVenue,
  bybit: createBybitVenue,
  okx: createOkxVenue,
  gate: createGateVenue,
  bitget: createBitgetVenue,
  kucoin: createKucoinVenue,
  mexc: createMexcVenue,
  whitebit: createWhitebitVenue,
});

export function createVenue(exchange, client) {
  const factory = FACTORIES[exchange];
  if (!factory) throw new Error(`unsupported exchange ${exchange}`);
  return factory(client);
}

/**
 * A real ccxt client for `exchange` with the given API credentials (`password`: the API passphrase
 * of OKX, Bitget and KuCoin), recording the JSON type of every
 * response field as sent (wire.mjs, I5): spot markets only, and on
 * Binance without the margin pair lists (`fetchMargins: false`; ccxt 4.5.95
 * js/src/binance.js:1370 and 3468-3475 otherwise call sapi/v1/margin/allPairs and
 * sapi/v1/margin/isolated/allPairs in loadMarkets, which a read-only key may not be allowed to call).
 */
export async function ccxtClient(exchange, { apiKey, secret, password }) {
  const { default: ccxt } = await import('ccxt');
  const options = { fetchMarkets: { types: ['spot'] } };
  if (exchange === 'binance') options.fetchMargins = false;
  // Classic accounts only (slice 2, non-goal): ccxt would otherwise ask KuCoin for the account mode.
  if (exchange === 'kucoin') options.uta = false;
  const credentials = { apiKey, secret, ...(password === undefined ? {} : { password }) };
  return trackWireTypes(new ccxt[exchange]({ ...credentials, enableRateLimit: true, options }));
}
