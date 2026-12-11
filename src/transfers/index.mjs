// Transfer adapters by exchange id (Phase B). Each takes the exchange's signed ccxt client (the same one
// the top-up venue uses) and calls the exchange's own endpoints; ccxt transfer() is never used.

import { createBinanceTransfers } from './binance.mjs';
import { createBitgetTransfers } from './bitget.mjs';
import { createBybitTransfers } from './bybit.mjs';
import { createGateTransfers } from './gate.mjs';
import { recordHttpStatus } from './http.mjs';
import { createKucoinTransfers } from './kucoin.mjs';
import { createMexcTransfers } from './mexc.mjs';
import { createOkxTransfers } from './okx.mjs';
import { createWhitebitTransfers } from './whitebit.mjs';

const FACTORIES = Object.freeze({
  binance: createBinanceTransfers,
  bybit: createBybitTransfers,
  okx: createOkxTransfers,
  gate: createGateTransfers,
  bitget: createBitgetTransfers,
  kucoin: createKucoinTransfers,
  mexc: createMexcTransfers,
  whitebit: createWhitebitTransfers,
});

export function createTransferAdapter(exchange, client) {
  const factory = FACTORIES[exchange];
  if (!factory) throw new Error(`unsupported exchange ${exchange}`);
  return factory(recordHttpStatus(client));
}
