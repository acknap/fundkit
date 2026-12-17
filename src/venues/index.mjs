// Exchange adapters by ccxt id. Each takes an injected ccxt-like client.

import { createAsterVenue } from './aster.mjs';
import { createBinanceVenue } from './binance.mjs';
import { createBitgetVenue } from './bitget.mjs';
import { createBybitVenue } from './bybit.mjs';
import { createGateVenue } from './gate.mjs';
import { createHyperliquidVenue } from './hyperliquid.mjs';
import { createKucoinVenue } from './kucoin.mjs';
import { createMexcVenue } from './mexc.mjs';
import { createOkxVenue } from './okx.mjs';
import { createWhitebitVenue } from './whitebit.mjs';
import { createTransferAdapter } from '../transfers/index.mjs';
import { trackWireTypes } from './wire.mjs';
import { isWalletExchange } from '../credentials/exchanges.mjs';

const FACTORIES = Object.freeze({
  binance: createBinanceVenue,
  bybit: createBybitVenue,
  okx: createOkxVenue,
  gate: createGateVenue,
  bitget: createBitgetVenue,
  kucoin: createKucoinVenue,
  mexc: createMexcVenue,
  whitebit: createWhitebitVenue,
  hyperliquid: createHyperliquidVenue,
  aster: createAsterVenue,
});

/** The exchanges with a Classic and a unified account mode (decision 9). */
const MODAL = Object.freeze(['bitget', 'kucoin']);

/**
 * The adapter for `exchange`. `detectMode` (Phase B, decision 9; set by the server): Bitget and KuCoin read the
 * account mode first and use the unified-account endpoints in a UTA; without it the Classic endpoints are used.
 */
export function createVenue(exchange, client, { detectMode = false, wallet } = {}) {
  const factory = FACTORIES[exchange];
  if (!factory) throw new Error(`unsupported exchange ${exchange}`);
  // A wallet exchange (Hyperliquid, Aster) gets its wallet context: the exchange wallet and the signer.
  if (isWalletExchange(exchange)) return factory(client, { wallet });
  if (detectMode && MODAL.includes(exchange)) return modalVenue(exchange, client, factory);
  return factory(client);
}

/**
 * The account mode for a top-up: 'classic' or 'uta'. A mode the exchange states but fundkit does not know is
 * ACCOUNT_MODE_UNKNOWN; a failed read is the exchange's own error (EXCHANGE_ERROR, as any failed read).
 */
async function accountMode(exchange, client) {
  try {
    return (await createTransferAdapter(exchange, client).detect()).mode;
  } catch (error) {
    if (error?.readError) throw error.readError;
    throw error;
  }
}

/** A venue that reads the account mode once, at its first call, then serves the matching endpoints. */
function modalVenue(exchange, client, factory) {
  let chosen = null;
  const venue = () => {
    chosen ??= accountMode(exchange, client).then((mode) => factory(client, { mode }));
    return chosen;
  };
  const label = factory(client).label;
  return {
    exchange,
    label,
    keyCheck: async () => (await venue()).keyCheck(),
    networkStatus: async (network) => (await venue()).networkStatus(network),
    depositAddress: async (network) => (await venue()).depositAddress(network),
    findDeposit: async (...args) => (await venue()).findDeposit(...args),
  };
}

/**
 * A real ccxt client for `exchange` with the given API credentials (`password`: the API passphrase
 * of OKX, Bitget and KuCoin), recording the JSON type of every
 * response field as sent (wire.mjs, I5): spot markets only, and on
 * Binance without the margin pair lists (`fetchMargins: false`; ccxt 4.5.95
 * js/src/binance.js:1370 and 3468-3475 otherwise call sapi/v1/margin/allPairs and
 * sapi/v1/margin/isolated/allPairs in loadMarkets, which a read-only key may not be allowed to call).
 */
export async function ccxtClient(exchange, { apiKey, secret, password } = {}) {
  const { default: ccxt } = await import('ccxt');
  if (isWalletExchange(exchange)) {
    // Hyperliquid and Aster: ccxt is the HTTP client of fundkit's own raw requests only; it holds no credential and
    // signs nothing (the keys are in the signer process; spec "Hyperliquid and Aster in fundkit" v2, decision 4).
    return trackWireTypes(new ccxt[exchange]({ enableRateLimit: true }));
  }
  const options = { fetchMarkets: { types: ['spot'] } };
  if (exchange === 'binance') options.fetchMargins = false;
  // Classic accounts only (slice 2, non-goal): ccxt would otherwise ask KuCoin for the account mode.
  if (exchange === 'kucoin') options.uta = false;
  const credentials = { apiKey, secret, ...(password === undefined ? {} : { password }) };
  return trackWireTypes(new ccxt[exchange]({ ...credentials, enableRateLimit: true, options }));
}
