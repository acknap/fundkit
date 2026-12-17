// Hyperliquid's balance for exchange_balances (spec "Hyperliquid and Aster in fundkit" v2, decisions 16 and 17). The
// balance is read without a key by the Hyperliquid wallet's address; Hyperliquid needs no internal transfer
// (`needed: false`, as Gate in a unified mode), so exchange_transfer moves nothing (non-goal: no transfer between the
// spot and perpetual balances). Sources: src/venues/hyperliquid-info.mjs.

import { hold } from '../errors.mjs';
import { hyperliquidInfo } from '../venues/hyperliquid-info.mjs';
import { DEFAULT_PRECISION } from './common.mjs';

const LABEL = 'Hyperliquid';

/** The hold for a mode whose balance fundkit does not read (decision 16): the mode is named. */
export function modeUnreadable(mode) {
  return hold(
    'BALANCE_UNREADABLE',
    `the Hyperliquid account mode is ${JSON.stringify(mode)}; fundkit reads the balance of the unifiedAccount, ` +
      'disabled and default modes only, so this balance is unreadable and fundkit tops up and withdraws nothing ' +
      'in this mode',
  );
}

export function createHyperliquidTransfers(client, { wallet } = {}) {
  const info = hyperliquidInfo(client);
  return {
    exchange: 'hyperliquid',
    label: LABEL,
    coin: 'USDC',
    precision: DEFAULT_PRECISION,
    whereToCheck: 'the Hyperliquid portfolio page',
    clientIdFor: () => null,

    async detect() {
      const mode = await info.mode(wallet.address);
      const unified = mode === 'unifiedAccount';
      return {
        mode,
        modeText: unified ? 'unified account' : mode,
        deposit: unified ? 'unified' : 'perp',
        trading: unified ? 'unified' : 'perp',
        needed: false,
      };
    },

    route() {
      throw hold('TRANSFER_NOT_NEEDED', 'Hyperliquid needs no transfer between accounts. Nothing was moved.');
    },

    /** Decision 16: the available USDC, or BALANCE_UNREADABLE naming the mode. */
    async depositAvailable() {
      const balance = await info.balance(wallet.address);
      if (!balance.readable) throw modeUnreadable(balance.mode);
      return { amount: balance.amount, field: balance.field };
    },

    async tradingTransferable() {
      throw hold('TRANSFER_NOT_NEEDED', 'Hyperliquid needs no transfer between accounts. Nothing was moved.');
    },

    async send() {
      return { state: 'refused', exchangeText: 'Hyperliquid needs no transfer between accounts' };
    },

    async resolve() {
      return { state: 'refused', exchangeText: 'Hyperliquid needs no transfer between accounts' };
    },
  };
}
