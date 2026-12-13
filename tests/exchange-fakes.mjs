// Fake OKX and KuCoin endpoints for a whole top-up and its automatic transfer (Phase B): the deposit-side reads
// of the top-up venues and the transfer endpoints, served to a real pinned ccxt client on a local transport
// (tests/wired.mjs). `state` is changed by the tests: deposits, the deposit address's account, the account mode.

import { NETWORKS } from '../src/networks.mjs';
import { ADDRESS } from './wired.mjs';

const { bsc, arbitrum } = NETWORKS;
export const OKX_CHAIN = 'USDT-Arbitrum One';

/** OKX: arbitrum deposits (OKX lists no BSC USDT) and transfers between 6 and 18. */
export function okxRoutes(state) {
  const ok = (data) => ({ code: '0', msg: '', data });
  state.okxDeposits ??= [];
  state.okxTransfers ??= [];
  state.okxTo ??= '6';
  return {
    'GET /api/v5/asset/currencies': ok([
      { ccy: 'USDT', chain: OKX_CHAIN, canDep: true, minDep: '0.1', ctAddr: arbitrum.usdt.toLowerCase() },
    ]),
    'GET /api/v5/asset/deposit-address': () =>
      ok([
        {
          chain: OKX_CHAIN,
          ctAddr: arbitrum.usdt.slice(-6),
          ccy: 'USDT',
          to: state.okxTo,
          addr: ADDRESS,
          selected: true,
        },
      ]),
    'GET /api/v5/asset/deposit-history': () => ok(state.okxDeposits),
    'GET /api/v5/account/config': () => ok([{ acctLv: state.okxAcctLv ?? '2' }]),
    'GET /api/v5/asset/balances': ok([{ ccy: 'USDT', availBal: '100', bal: '100' }]),
    'GET /api/v5/account/max-withdrawal': ok([{ ccy: 'USDT', maxWd: '50' }]),
    'POST /api/v5/asset/transfer': (request) => {
      const transId = String(1000 + state.okxTransfers.length);
      state.okxTransfers.push({ ...request.body, transId, state: 'success' });
      return ok([
        {
          transId,
          ccy: 'USDT',
          clientId: request.body.clientId,
          from: request.body.from,
          amt: request.body.amt,
          to: request.body.to,
        },
      ]);
    },
    'GET /api/v5/asset/transfer-state': (request) =>
      ok(
        state.okxTransfers
          .filter((row) => row.clientId === request.query.clientId)
          .map((row) => ({ ...row, ccy: 'USDT', type: '0' })),
      ),
  };
}

/** An OKX deposit history row for `txId`. */
export function okxDeposit(txId, fields = {}) {
  return { ccy: 'USDT', chain: OKX_CHAIN, amt: '2', state: '2', txId, ts: String(Date.now()), ...fields };
}

const kucoinOk = (data) => ({ code: '200000', data });
const KUCOIN_NAMES = { bsc: 'BEP20', arbitrum: 'ARBITRUM' };

function kucoinChain(network) {
  return {
    chainName: KUCOIN_NAMES[network.key],
    depositMinSize: '1',
    isDepositEnabled: true,
    isWithdrawEnabled: true,
    contractAddress: network.usdt.toLowerCase(),
    needTag: false,
    chainId: network.ids.kucoin,
  };
}

/**
 * KuCoin in the Classic (state.kucoinMode 'CLASSIC', default) or the unified account ('UNIFIED'): currencies,
 * the v3 and UA v2 deposit address and history, and the transfers of both modes.
 */
export function kucoinRoutes(state) {
  state.kucoinDeposits ??= [];
  state.kucoinTransfers ??= [];
  state.kucoinTo ??= 'MAIN';
  state.kucoinTradeAvailable ??= '100';
  const page = (items) =>
    kucoinOk({ currentPage: 1, pageSize: 500, totalNum: items.length, totalPage: 1, items });
  const network = (id) => Object.values(NETWORKS).find((entry) => entry.ids.kucoin === id) ?? bsc;
  return {
    'GET /api/ua/v2/account/mode': () =>
      kucoinOk({
        selfAccountMode: state.kucoinMode ?? 'CLASSIC',
        unifiedSubAccount: [],
        classicSubAccount: [],
      }),
    'GET /api/v3/currencies/USDT': kucoinOk({
      currency: 'USDT',
      precision: 8,
      chains: [kucoinChain(bsc), kucoinChain(arbitrum)],
    }),
    'GET /api/v3/deposit-addresses': (request) =>
      kucoinOk([
        {
          address: ADDRESS,
          memo: '',
          chainId: request.query.chain,
          to: state.kucoinTo,
          currency: 'USDT',
          contractAddress: network(request.query.chain).usdt.toLowerCase(),
          chainName: 'BEP20',
        },
      ]),
    'GET /api/v1/deposits': () => page(state.kucoinDeposits),
    'GET /api/ua/v2/asset/deposit/address': () =>
      kucoinOk([
        {
          address: ADDRESS,
          memo: null,
          remark: null,
          chain: 'bsc',
          expirationDate: 0,
          currency: 'USDT',
          contractAddress: bsc.usdt.toLowerCase(),
          chainName: 'BEP20',
          toAccountType: state.kucoinTo,
        },
        {
          address: ADDRESS,
          memo: null,
          remark: null,
          chain: 'arbitrum',
          expirationDate: 0,
          currency: 'USDT',
          contractAddress: arbitrum.usdt.toLowerCase(),
          chainName: 'ARBITRUM',
          toAccountType: state.kucoinTo,
        },
      ]),
    'GET /api/ua/v2/asset/deposit/history': () => page(state.kucoinDeposits),
    // Classic spot accounts: Funding (main) and Spot (trade, state.kucoinTradeAvailable), filtered by `type`.
    'GET /api/v1/accounts': (request) =>
      kucoinOk(
        [
          { id: 'm', currency: 'USDT', type: 'main', balance: '100', available: '100', holds: '0' },
          {
            id: 't',
            currency: 'USDT',
            type: 'trade',
            balance: state.kucoinTradeAvailable,
            available: state.kucoinTradeAvailable,
            holds: '0',
          },
        ].filter((row) => request.query.type === undefined || row.type === request.query.type),
      ),
    'GET /api/v1/account-overview': '{"code":"200000","data":{"currency":"USDT","maxWithdrawAmount":50}}',
    'GET /api/ua/v2/account/transfer-quota': (request) =>
      kucoinOk({ accountType: request.query.accountType, currency: 'USDT', transferable: '100' }),
    'POST /api/v3/accounts/universal-transfer': (request) => {
      state.kucoinTransfers.push({ ...request.body, at: Date.now() });
      return kucoinOk({ orderId: `o${state.kucoinTransfers.length}` });
    },
    'POST /api/ua/v2/account/transfer': (request) => {
      state.kucoinTransfers.push({ ...request.body, at: Date.now() });
      return kucoinOk({ orderId: `u${state.kucoinTransfers.length}`, clientOid: request.body.clientOid });
    },
    'GET /api/v1/accounts/ledgers': (request) =>
      page(
        state.kucoinTransfers
          .filter(
            (row) => ['MAIN', 'TRADE'].includes(row.fromAccountType) && request.query.direction === 'out',
          )
          .map((row, i) => ({
            id: `l${i}`,
            currency: 'USDT',
            amount: row.amount,
            fee: '0',
            accountType: row.fromAccountType,
            bizType: 'Transfer',
            direction: 'out',
            createdAt: row.at,
          })),
      ),
    'GET /api/ua/v2/account/ledger': (request) =>
      kucoinOk({
        lastId: null,
        items: state.kucoinTransfers
          .filter((row) => row.fromAccountType === 'FUNDING' && request.query.direction === 'OUT')
          .map((row, i) => ({
            id: `g${i}`,
            currency: 'USDT',
            amount: row.amount,
            fee: '0',
            accountType: 'FUNDING',
            businessType: 'Transfer',
            direction: 'OUT',
            ts: row.at,
          })),
      }),
  };
}

/** A KuCoin deposit record for `txHash` (Classic and UA v2 history rows share these fields). */
export function kucoinDeposit(txHash, fields = {}) {
  return {
    id: 'd1',
    currency: 'USDT',
    chain: 'bsc',
    status: 'SUCCESS',
    address: ADDRESS,
    memo: '',
    isInner: false,
    amount: '1.00000000',
    fee: '0',
    walletTxId: txHash,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    remark: 'Deposit',
    arrears: false,
    ...fields,
  };
}
