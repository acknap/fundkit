// Transfer adapters by exchange id (Phase B). Each takes the exchange's signed ccxt client (the same one
// the top-up venue uses) and calls the exchange's own endpoints; ccxt transfer() is never used.

import { createBinanceTransfers } from './binance.mjs';
import { createBybitTransfers } from './bybit.mjs';
import { createGateTransfers } from './gate.mjs';
import { recordHttpStatus } from './http.mjs';
import { createOkxTransfers } from './okx.mjs';

const FACTORIES = Object.freeze({
  binance: createBinanceTransfers,
  bybit: createBybitTransfers,
  okx: createOkxTransfers,
  gate: createGateTransfers,
});

export function createTransferAdapter(exchange, client) {
  const factory = FACTORIES[exchange];
  if (!factory) throw new Error(`unsupported exchange ${exchange}`);
  return factory(recordHttpStatus(client));
}
