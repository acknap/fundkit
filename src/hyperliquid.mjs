// Hyperliquid protocol constants and the one action fundkit signs for it (spec "Hyperliquid and Aster in fundkit" v2,
// decisions 5 (b), 6, 16 and 19). Shared by the signer process (which signs) and the MCP process (which reads).
//
// Sources (read 2026-12-13):
// - Hyperliquid docs, "Exchange endpoint", "Initiate a withdrawal request": action {type "withdraw3",
//   hyperliquidChain "Mainnet", signatureChainId, amount (string), time (ms), destination}, outer nonce = time, a
//   user-signed action. "Info endpoint": userAbstraction, clearinghouseState, spotClearinghouseState,
//   userNonFundingLedgerUpdates {user, startTime, endTime?}.
// - ccxt 4.5.95 js/src/hyperliquid.js withdraw() and buildWithdrawSig(): EIP-712 domain {name
//   "HyperliquidSignTransaction", version "1", chainId 421614 (signatureChainId "0x66eee"), verifyingContract 0x0},
//   primary type "HyperliquidTransaction:Withdraw" {hyperliquidChain string, destination string, amount string, time
//   uint64}; signature {r, s, v}. The official Python SDK signs user actions the same way.
// - Observed on api.hyperliquid.xyz on 2026-12-13: a withdraw ledger entry {"type":"withdraw","usdc":"469.0",
//   "nonce":<time × 1000>,"fee":"1.0"} whose hash is the Arbitrum transaction paying 469.0 USDC to the user: the
//   fee of 1 USDC comes out of the amount of the action, so fundkit sends the amount plus 1 (fee mode `deducted`).

export const HYPERLIQUID_API = 'https://api.hyperliquid.xyz';
export const HYPERLIQUID_CHAIN = 'Mainnet';
export const SIGNATURE_CHAIN_ID = '0x66eee';
export const WITHDRAW_FEE = '1';

export const WITHDRAW_DOMAIN = Object.freeze({
  name: 'HyperliquidSignTransaction',
  version: '1',
  chainId: 421614,
  verifyingContract: '0x0000000000000000000000000000000000000000',
});

export const WITHDRAW_TYPES = Object.freeze({
  'HyperliquidTransaction:Withdraw': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'destination', type: 'string' },
    { name: 'amount', type: 'string' },
    { name: 'time', type: 'uint64' },
  ],
});

/** The withdraw3 action for `amount` (decimal string) to `destination` at `time` (ms). */
export function withdrawAction({ amount, destination, time }) {
  return {
    type: 'withdraw3',
    hyperliquidChain: HYPERLIQUID_CHAIN,
    signatureChainId: SIGNATURE_CHAIN_ID,
    amount,
    time,
    destination,
  };
}

/** The typed-data message the withdraw3 signature covers. */
export function withdrawMessage({ amount, destination, time }) {
  return { hyperliquidChain: HYPERLIQUID_CHAIN, destination, amount, time: BigInt(time) };
}
