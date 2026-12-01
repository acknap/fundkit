// The EVM networks fundkit sends USDT on, in the order it tries them when the owner names none.
//
// Exchange network ids are the ones ccxt 4.5.95 maps the unified codes to
// (node_modules/ccxt/js/src/binance.js and bybit.js, `options.networks`):
// Binance BEP20 -> 'BSC', ARBITRUM -> 'ARBITRUM'; Bybit BEP20 -> 'BSC', ARBITRUM -> 'ARBI'.
// `ccxtCode` is ccxt's unified network code, used with ccxt's unified deposit-address calls.
//
// Slice 2 ids, each checked against the exchange's own docs (sources in src/venues/<exchange>.mjs):
// OKX `chain` "USDT-Arbitrum One" (OKX lists no USDT on BSC: null); Gate `chain` BSC / ARBEVM;
// Bitget Classic `chain` BEP20 / ArbitrumOne; KuCoin Classic `chainId` bsc / arbitrum; MEXC
// `netWork` BSC / ARB (rows are matched through the currency-config row); WhiteBIT network
// BEP20 / ARBITRUM.

export const NETWORKS = Object.freeze({
  bsc: Object.freeze({
    key: 'bsc',
    label: 'BNB Smart Chain (BEP20)',
    chainId: 56,
    usdt: '0x55d398326f99059fF775485246999027B3197955',
    decimals: 18,
    nativeSymbol: 'BNB',
    explorer: 'https://bscscan.com/tx/',
    ids: Object.freeze({
      binance: 'BSC',
      bybit: 'BSC',
      okx: null,
      gate: 'BSC',
      bitget: 'BEP20',
      kucoin: 'bsc',
      mexc: 'BSC',
      whitebit: 'BEP20',
    }),
    ccxtCode: 'BEP20',
    defaultRpc: 'https://bsc-dataseed.bnbchain.org',
    rpcEnv: 'FUNDKIT_RPC_BSC',
    synonyms: Object.freeze([
      'BSC',
      'BEP20',
      'BEP-20',
      'BNB',
      'BNB CHAIN',
      'BNB SMART CHAIN',
      'BINANCE SMART CHAIN',
    ]),
  }),
  arbitrum: Object.freeze({
    key: 'arbitrum',
    label: 'Arbitrum One',
    chainId: 42161,
    usdt: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
    decimals: 6,
    nativeSymbol: 'ETH',
    explorer: 'https://arbiscan.io/tx/',
    ids: Object.freeze({
      binance: 'ARBITRUM',
      bybit: 'ARBI',
      okx: 'USDT-Arbitrum One',
      gate: 'ARBEVM',
      bitget: 'ArbitrumOne',
      kucoin: 'arbitrum',
      mexc: 'ARB',
      whitebit: 'ARBITRUM',
    }),
    ccxtCode: 'ARBITRUM',
    defaultRpc: 'https://arb1.arbitrum.io/rpc',
    rpcEnv: 'FUNDKIT_RPC_ARBITRUM',
    synonyms: Object.freeze(['ARBITRUM', 'ARBITRUM ONE', 'ARBITRUM-ONE', 'ARB', 'ARBI', 'ARBONE']),
  }),
});

/** Without a named network, the first of these whose USDT deposit is enabled is used. */
export const NETWORK_ORDER = Object.freeze(['bsc', 'arbitrum']);

/** The network key for a user's network name ("BSC", "Arbitrum One"), or null. */
export function normalizeNetwork(name) {
  if (typeof name !== 'string') return null;
  const wanted = name.trim().toUpperCase().replace(/\s+/g, ' ');
  if (!wanted) return null;
  return NETWORK_ORDER.find((key) => NETWORKS[key].synonyms.includes(wanted)) ?? null;
}

export function networkByChainId(chainId) {
  return Object.values(NETWORKS).find((network) => network.chainId === chainId) ?? null;
}

/** The RPC endpoint for a network: its environment override, else the documented public default. */
export function rpcUrl(network, env = process.env) {
  const override = env[network.rpcEnv];
  return typeof override === 'string' && override.length > 0 ? override : network.defaultRpc;
}

export function explorerLink(network, hash) {
  return `${network.explorer}${hash}`;
}
