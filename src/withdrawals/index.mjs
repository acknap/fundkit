// Withdrawal adapters by exchange id (Phase C). Each takes the exchange's signed ccxt client (the same one the
// top-up venue and the transfer adapter use) and calls the exchange's own endpoints; ccxt withdraw() is never
// used. Mode detection and the source account's available USDT are Phase B's (the transfer adapter's).

import { recordHttpStatus } from '../transfers/http.mjs';
import { createTransferAdapter } from '../transfers/index.mjs';
import { createAsterWithdrawals } from './aster.mjs';
import { createBinanceWithdrawals } from './binance.mjs';
import { createBitgetWithdrawals } from './bitget.mjs';
import { createBybitWithdrawals } from './bybit.mjs';
import { createGateWithdrawals } from './gate.mjs';
import { createHyperliquidWithdrawals } from './hyperliquid.mjs';
import { createKucoinWithdrawals } from './kucoin.mjs';
import { createMexcWithdrawals } from './mexc.mjs';
import { createOkxWithdrawals } from './okx.mjs';
import { createWhitebitWithdrawals } from './whitebit.mjs';

const FACTORIES = Object.freeze({
  binance: createBinanceWithdrawals,
  bybit: createBybitWithdrawals,
  okx: createOkxWithdrawals,
  gate: createGateWithdrawals,
  bitget: createBitgetWithdrawals,
  kucoin: createKucoinWithdrawals,
  mexc: createMexcWithdrawals,
  whitebit: createWhitebitWithdrawals,
  hyperliquid: createHyperliquidWithdrawals,
  aster: createAsterWithdrawals,
});

/** `wallet`: a wallet exchange's context (Hyperliquid, Aster: the exchange wallet and the signer), else undefined. */
export function createWithdrawalAdapter(exchange, client, wallet) {
  const factory = FACTORIES[exchange];
  if (!factory) throw new Error(`unsupported exchange ${exchange}`);
  const marked = recordHttpStatus(client);
  if (wallet === undefined) return factory(marked, createTransferAdapter(exchange, marked));
  return factory(marked, createTransferAdapter(exchange, marked, wallet), { wallet });
}
