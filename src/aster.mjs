// Aster protocol constants and the request shapes fundkit signs (spec "Hyperliquid and Aster in fundkit" v2,
// decisions 5 (c), 5 (d), 6, 20 to 23). Shared by the signer process (which signs) and the MCP process (which sends).
//
// Sources (read 2026-12-13):
// - github.com/asterdex/api-docs at 4dbab47 (2026-12-04): "V3(Recommended)/EN/aster-finance-futures-api-v3.md"
//   (V3 nonce: the current time in microseconds, valid within 60 s, never reused per signer; GET /fapi/v3/balance;
//   POST /fapi/v3/asset/wallet/transfer {amount, asset, clientTranId, kindType FUTURE_SPOT | SPOT_FUTURE} answering
//   {tranId, status "SUCCESS"}; error codes, -4115 DUPLICATED_CLIENT_TRAN_ID), ".../aster-finance-spot-api-v3.md"
//   (GET /api/v3/account on sapi: balances [{asset, free, locked}]), "demo/aster-deposit-withdrawal.md" (POST
//   /fapi/v3/aster/user-withdraw-info: balances.USDT.chainBalances.<chainId>.withdrawFee and limits; POST
//   /fapi/v3/aster/deposit-withdraw-history: [{id, type DEPOSIT | WITHDRAW, asset, amount, state PROCESSING |
//   SUCCESS | FAILED, txHash, time, chainId, accountType spot | perp}]; POST /fapi/v3/aster/user-withdraw {chainId,
//   asset, amount, fee, receiver, userNonce, userSignature} answering {withdrawId, hash} where hash "is the digest of
//   the user's signature", not a transaction hash).
// - github.com/asterdex/API-demo futures-v3-demo/utils.js (signParamsWeb3: the URL-encoded parameter string with
//   nonce, user and signer appended, signed as EIP-712 {Message: [{msg: string}]} in the domain
//   {AsterSignTransaction, 1, 1666, 0x0}; the body is that string and `&signature=`) and 58_withdrawEvm.js (the
//   withdrawal userSignature: domain {Aster, 1, <withdraw chain id>, 0x0}, type Action, "destination Chain" BSC or
//   Arbitrum, "aster chain" Mainnet, nonce = userNonce in microseconds, signed by the account's own wallet).
// - ccxt 4.5.95 js/src/aster.js sign() and signWithdrawPayload(): the same two typed-data shapes.

export const ASTER_FAPI = 'https://fapi.asterdex.com';
export const ASTER_SAPI = 'https://sapi.asterdex.com';

/** The Aster deposit vaults (decision 6), by chain id. */
export const ASTER_VAULTS = Object.freeze({
  56: '0x128463A60784c4D3f46c23Af3f65Ed859Ba87974',
  42161: '0x9E36CB86a159d479cEd94Fa05036f235Ac40E1d5',
});

/** The withdrawal chain names of the userSignature ("destination Chain"), by chain id. */
export const WITHDRAW_CHAIN_NAMES = Object.freeze({ 56: 'BSC', 42161: 'Arbitrum' });

export const REQUEST_DOMAIN = Object.freeze({
  name: 'AsterSignTransaction',
  version: '1',
  chainId: 1666,
  verifyingContract: '0x0000000000000000000000000000000000000000',
});
export const REQUEST_TYPES = Object.freeze({ Message: [{ name: 'msg', type: 'string' }] });

export const WITHDRAW_TYPES = Object.freeze({
  Action: [
    { name: 'type', type: 'string' },
    { name: 'destination', type: 'address' },
    { name: 'destination Chain', type: 'string' },
    { name: 'token', type: 'string' },
    { name: 'amount', type: 'string' },
    { name: 'fee', type: 'string' },
    { name: 'nonce', type: 'uint256' },
    { name: 'aster chain', type: 'string' },
  ],
});

/** The withdrawal domain of chain `chainId`. */
export function withdrawDomain(chainId) {
  return { name: 'Aster', version: '1', chainId, verifyingContract: REQUEST_DOMAIN.verifyingContract };
}

const DECIMAL = /^\d+(?:\.\d+)?$/;
const CLIENT_TRAN_ID = /^[0-9a-f]{32}$/;

/**
 * Decision 5 (d): the requests the signer signs, with the parameters each may carry and a check of their values.
 * The signature covers only the parameter string, not the path, so each path's parameters are fixed here: a
 * signature made for one of these cannot carry the parameters of another endpoint. The withdrawal itself is signed by
 * its own operation (signAsterWithdraw), which builds its userSignature too.
 */
export const SIGNED_REQUESTS = Object.freeze({
  'GET /fapi/v3/balance': { base: ASTER_FAPI, params: {} },
  'GET /api/v3/account': { base: ASTER_SAPI, params: {} },
  'POST /fapi/v3/aster/deposit-withdraw-history': { base: ASTER_FAPI, params: {} },
  'POST /fapi/v3/aster/user-withdraw-info': { base: ASTER_FAPI, params: {} },
  'POST /fapi/v3/aster/user-withdraw': { base: ASTER_FAPI, params: null },
  'POST /fapi/v3/asset/wallet/transfer': {
    base: ASTER_FAPI,
    params: {
      amount: (value) => DECIMAL.test(value),
      asset: (value) => value === 'USDT',
      clientTranId: (value) => CLIENT_TRAN_ID.test(value),
      kindType: (value) => value === 'SPOT_FUTURE' || value === 'FUTURE_SPOT',
    },
  },
});

/** The parameter string Aster signs and receives: `key=value` pairs, URL-encoded as the official demo does. */
export function queryString(params) {
  return Object.entries(params)
    .map(
      ([key, value]) =>
        `${key}=${encodeURIComponent(String(value)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    )
    .join('&');
}
