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
//
// Spec "Hyperliquid and Aster in fundkit" v2, decisions 6, 7 and 24: Hyperliquid uses USDC on Arbitrum One only (its id
// is the network fundkit sends on; bsc is not listed); Aster uses USDT on both networks (its ids are the chain ids of
// its withdrawal and history records). `coins` holds each network's tokens by symbol; `usdt` and `decimals` stay the
// USDT contract and decimals every existing record and plan names. HyperEVM is read only (the CCTP proofs), never sent
// on, so it is not in NETWORKS.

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
      hyperliquid: null,
      aster: '56',
    }),
    coins: Object.freeze({
      USDT: Object.freeze({ contract: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 }),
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
      hyperliquid: 'Arbitrum',
      aster: '42161',
    }),
    coins: Object.freeze({
      USDT: Object.freeze({ contract: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 }),
      USDC: Object.freeze({ contract: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 }),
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

/** Decision 7: the coin an exchange's plans move: USDC for Hyperliquid, USDT for the nine others. */
export function coinOf(exchange) {
  return exchange === 'hyperliquid' ? 'USDC' : 'USDT';
}

/** The token `symbol` on `network` as a plan's `token` object {symbol, contract, decimals}, or null when not listed. */
export function tokenOf(network, symbol) {
  const coin = network?.coins?.[symbol];
  return coin ? { symbol, contract: coin.contract, decimals: coin.decimals } : null;
}

/**
 * Whether a plan's `token` object is exactly a token of `network` (its symbol, contract and decimals as the network
 * table lists them). Every top-up and withdrawal record is checked with it.
 */
export function isNetworkToken(network, token) {
  const known = token && typeof token === 'object' ? tokenOf(network, token.symbol) : null;
  return Boolean(known && token.contract === known.contract && token.decimals === known.decimals);
}

/** HyperEVM (decision 24): read only, for the CCTP proofs of a Hyperliquid top-up. */
export const HYPEREVM = Object.freeze({
  key: 'hyperevm',
  label: 'HyperEVM',
  chainId: 999,
  nativeSymbol: 'HYPE',
  explorer: 'https://hyperevmscan.io/tx/',
  defaultRpc: 'https://rpc.hyperliquid.xyz/evm',
  rpcEnv: 'FUNDKIT_RPC_HYPEREVM',
});

export function explorerLink(network, hash) {
  return `${network.explorer}${hash}`;
}
