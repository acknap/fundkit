// Exchange adapters by ccxt id. Each takes an injected ccxt-like client.

import { createBinanceVenue } from './binance.mjs';
import { createBybitVenue } from './bybit.mjs';

const FACTORIES = Object.freeze({ binance: createBinanceVenue, bybit: createBybitVenue });

export function createVenue(exchange, client) {
  const factory = FACTORIES[exchange];
  if (!factory) throw new Error(`unsupported exchange ${exchange}`);
  return factory(client);
}

/** A real ccxt client for `exchange` with the given API credentials (spot markets only). */
export async function ccxtClient(exchange, { apiKey, secret }) {
  const { default: ccxt } = await import('ccxt');
  return new ccxt[exchange]({
    apiKey,
    secret,
    enableRateLimit: true,
    options: { fetchMarkets: { types: ['spot'] } },
  });
}
