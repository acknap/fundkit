// Fake ccxt-like exchange clients with the response shapes of Binance and Bybit (as ccxt 4.5.95
// returns them for the calls fundkit makes). No test contacts a real exchange.

import { NETWORKS } from '../src/networks.mjs';

export const DEPOSIT_ADDRESS = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const DAY = 24 * 60 * 60_000;

function failing(error) {
  if (error) throw Object.assign(new Error(error.message ?? 'fake exchange error'), error);
}

/**
 * A fake Binance client. `state` fields (all optional) change its answers:
 * networks: {bsc: {depositEnable, contractAddress, withdrawTag, busy, depositMin?}, arbitrum: ...}
 * address: the deposit address (both reads), addressListAddress / gatedAddress: override one read
 * addressListCoin: the address row's `coin` (default 'ETH'); addressRows: the whole address list
 * tag: the address tag; deposits: rows for sapiGetCapitalDepositHisrec; restrictions: key check.
 * Transfers (Phase B, classic account): spotFree, fundingFree, futuresMax (the figures, decimal strings);
 * transfers: the universal transfers sent (their history rows); transferError: thrown by the transfer call.
 */
export function fakeBinanceClient(state = {}) {
  const calls = [];
  const s = {
    restrictions: { enableReading: true, ipRestrict: true },
    networks: { bsc: { depositEnable: true }, arbitrum: { depositEnable: true } },
    address: DEPOSIT_ADDRESS,
    tag: '',
    deposits: [],
    spotFree: '100',
    fundingFree: '0',
    futuresMax: '50',
    transfers: [],
    transferError: null,
    ...state,
  };
  const row = (key) => {
    const network = NETWORKS[key];
    const custom = s.networks[key] ?? {};
    return {
      network: network.ids.binance,
      coin: 'USDT',
      name: network.label,
      depositEnable: true,
      withdrawEnable: true,
      contractAddress: network.usdt.toLowerCase(),
      sameAddress: false,
      withdrawTag: false,
      memoRegex: '',
      depositDust: '0.01',
      busy: false,
      ...custom,
    };
  };
  const networkFor = (id) => Object.values(NETWORKS).find((network) => network.ids.binance === id);
  return {
    state: s,
    calls,
    async sapiGetAccountApiRestrictions() {
      calls.push(['sapiGetAccountApiRestrictions']);
      failing(s.error);
      return s.restrictions;
    },
    async sapiGetCapitalConfigGetall() {
      calls.push(['sapiGetCapitalConfigGetall']);
      failing(s.error);
      return [
        { coin: 'BTC', networkList: [] },
        {
          coin: 'USDT',
          networkList: Object.keys(s.networks)
            .filter((key) => s.networks[key])
            .map(row),
        },
      ];
    },
    async fetchDepositAddress(code, params) {
      calls.push(['fetchDepositAddress', code, params]);
      failing(s.error);
      const address = s.gatedAddress ?? s.address;
      return {
        currency: code,
        network: params.network,
        address,
        tag: s.tag || undefined,
        info: { coin: code, address, tag: s.tag, url: 'https://example.invalid' },
      };
    },
    // The row shape matches a live, read-only response of 2026-12-01 for {coin: 'USDT', network:
    // 'BSC'} and {coin: 'USDT', network: 'ARBITRUM'} (the same address on both):
    //   [{"coin":"ETH","address":"0x<40 hex>","tag":"","isDefault":1}]
    // Binance documents `coin` here as the network address space, "ETH for all EVM-like network"
    // (https://developers.binance.com/docs/wallet/capital/fetch-deposit-address-list-with-network).
    // `addressRows` replaces the whole answer; `addressListCoin` / `addressListAddress` change the row.
    async sapiGetCapitalDepositAddressList(params) {
      calls.push(['sapiGetCapitalDepositAddressList', params]);
      failing(s.error);
      if (!networkFor(params.network)) return [];
      if (s.addressRows) return s.addressRows;
      return [
        {
          coin: s.addressListCoin ?? 'ETH',
          address: s.addressListAddress ?? s.address,
          tag: s.tag,
          isDefault: 1,
        },
      ];
    },
    // Like Binance: filters by coin and txId (exact string), a [startTime, endTime] window on
    // insertTime that defaults to the last 90 days, newest first, offset/limit pages (limit 1000).
    async sapiGetCapitalDepositHisrec(params = {}) {
      calls.push(['sapiGetCapitalDepositHisrec', params]);
      failing(s.error);
      const now = s.now ?? Date.now();
      const end = params.endTime ?? now;
      const start = params.startTime ?? end - 90 * DAY;
      const both = params.startTime !== undefined && params.endTime !== undefined;
      if (both && end - start >= 90 * DAY) {
        throw new Error('binance {"code":-1127,"msg":"More than 90 days."}');
      }
      const limit = Math.min(params.limit ?? 1000, 1000);
      const offset = params.offset ?? 0;
      return s.deposits
        .filter((entry) => params.coin === undefined || entry.coin === params.coin)
        .filter((entry) => params.txId === undefined || entry.txId === params.txId)
        .filter((entry) => (entry.insertTime ?? now) >= start && (entry.insertTime ?? now) <= end)
        .sort((a, b) => (b.insertTime ?? now) - (a.insertTime ?? now))
        .slice(offset, offset + limit);
    },
    // Phase B transfers of a classic account (src/transfers/binance.mjs), as Binance answers them.
    async sapiGetPortfolioAccount() {
      calls.push(['sapiGetPortfolioAccount']);
      failing(s.error);
      throw new Error('binance {"code":-21001,"msg":"Request ID is not a Portfolio Margin Account."}');
    },
    async sapiV3PostAssetGetUserAsset(params) {
      calls.push(['sapiV3PostAssetGetUserAsset', params]);
      failing(s.error);
      return [{ asset: 'USDT', free: s.spotFree, locked: '0', freeze: '0', withdrawing: '0' }];
    },
    async sapiPostAssetGetFundingAsset(params) {
      calls.push(['sapiPostAssetGetFundingAsset', params]);
      failing(s.error);
      return [{ asset: 'USDT', free: s.fundingFree, locked: '0', freeze: '0', withdrawing: '0' }];
    },
    async fapiPrivateV3GetBalance() {
      calls.push(['fapiPrivateV3GetBalance']);
      failing(s.error);
      return [{ asset: 'USDT', balance: s.futuresMax, maxWithdrawAmount: s.futuresMax }];
    },
    async sapiPostAssetTransfer(params) {
      calls.push(['sapiPostAssetTransfer', params]);
      failing(s.error);
      failing(s.transferError);
      const tranId = 13526853623 + s.transfers.length;
      s.transfers.push({
        asset: params.asset,
        amount: params.amount,
        type: params.type,
        status: 'CONFIRMED',
        tranId,
        timestamp: Date.now(),
      });
      return { tranId };
    },
    async sapiGetAssetTransfer(params) {
      calls.push(['sapiGetAssetTransfer', params]);
      failing(s.error);
      const rows = s.transfers.filter((entry) => entry.type === params.type);
      return { total: rows.length, rows };
    },
  };
}

/** A Binance deposit history row. */
export function binanceDeposit({
  txId,
  amount = '2',
  status = 1,
  network = 'BSC',
  travelRuleStatus = 0,
  insertTime = Date.now(),
}) {
  return {
    id: '769800519366885376',
    amount,
    coin: 'USDT',
    network,
    status,
    address: DEPOSIT_ADDRESS,
    addressTag: '',
    txId,
    insertTime,
    transferType: 0,
    confirmTimes: '12/12',
    unlockConfirm: 0,
    walletType: 0,
    travelRuleStatus,
  };
}

/**
 * A fake Bybit client. `state`: chains: {bsc: {chainDeposit, depositMin?, contractAddress}, ...},
 * address, rawAddress / gatedAddress, tag, deposits, apiInfo (key check result).
 */
export function fakeBybitClient(state = {}) {
  const calls = [];
  const s = {
    apiInfo: { readOnly: 1, isMaster: true, permissions: { Wallet: ['AccountTransfer'] } },
    chains: { bsc: { chainDeposit: '1', depositMin: '0' }, arbitrum: { chainDeposit: '1', depositMin: '0' } },
    address: DEPOSIT_ADDRESS,
    tag: '',
    deposits: [],
    unifiedMarginStatus: 5,
    fundTransferable: '100',
    unifiedTransferable: '50',
    transfers: [],
    ...state,
  };
  const chainRow = (key) => {
    const network = NETWORKS[key];
    return {
      chainType: network.label,
      confirmation: '15',
      withdrawFee: '0.3',
      depositMin: '0',
      withdrawMin: '10',
      chain: network.ids.bybit,
      chainDeposit: '1',
      chainWithdraw: '1',
      minAccuracy: '8',
      withdrawPercentageFee: '0',
      contractAddress: network.usdt,
      ...s.chains[key],
    };
  };
  const addressRow = (network, address) => ({
    chainType: network.label,
    addressDeposit: address,
    tagDeposit: s.tag,
    chain: network.ids.bybit,
    batchReleaseLimit: '-1',
    contractAddress: network.usdt.slice(-6),
  });
  const byId = (id) => Object.values(NETWORKS).find((network) => network.ids.bybit === id);
  return {
    state: s,
    calls,
    async privateGetV5UserQueryApi() {
      calls.push(['privateGetV5UserQueryApi']);
      failing(s.error);
      return { retCode: 0, retMsg: 'OK', result: s.apiInfo };
    },
    async privateGetV5AssetCoinQueryInfo(params) {
      calls.push(['privateGetV5AssetCoinQueryInfo', params]);
      failing(s.error);
      const chains = Object.keys(s.chains)
        .filter((key) => s.chains[key])
        .map(chainRow);
      return { retCode: 0, retMsg: '', result: { rows: [{ name: 'USDT', coin: 'USDT', chains }] } };
    },
    async fetchDepositAddressesByNetwork(code, params) {
      calls.push(['fetchDepositAddressesByNetwork', code, params]);
      failing(s.error);
      const network = Object.values(NETWORKS).find((n) => n.ccxtCode === params.network);
      const info = addressRow(network, s.gatedAddress ?? s.address);
      return {
        [params.network]: {
          info,
          currency: code,
          network: params.network,
          address: info.addressDeposit,
          tag: s.tag,
        },
      };
    },
    async privateGetV5AssetDepositQueryAddress(params) {
      calls.push(['privateGetV5AssetDepositQueryAddress', params]);
      failing(s.error);
      const network = byId(params.chainType);
      return {
        retCode: 0,
        retMsg: 'success',
        result: { coin: 'USDT', chains: network ? [addressRow(network, s.rawAddress ?? s.address)] : [] },
      };
    },
    // Like Bybit: filters by coin and txID (exact string), a [startTime, endTime] window on
    // successAt that defaults to the last 30 days (endTime - startTime < 30 days), pages of
    // `limit` (default and maximum 50) chained by nextPageCursor.
    async privateGetV5AssetDepositQueryRecord(params = {}) {
      calls.push(['privateGetV5AssetDepositQueryRecord', params]);
      failing(s.error);
      const now = s.now ?? Date.now();
      const end = params.endTime ?? now;
      const start = params.startTime ?? end - 30 * DAY;
      if (params.startTime !== undefined && params.endTime !== undefined && end - start >= 30 * DAY) {
        return { retCode: 10001, retMsg: 'endTime - startTime should be less than 30 days', result: {} };
      }
      const limit = Math.min(params.limit ?? 50, 50);
      const offset = params.cursor ? Number(params.cursor) : 0;
      const time = (row) => Number(row.successAt ?? now);
      const rows = s.deposits
        .filter((row) => params.coin === undefined || row.coin === params.coin)
        .filter((row) => params.txID === undefined || row.txID === params.txID)
        .filter((row) => time(row) >= start && time(row) <= end)
        .sort((a, b) => time(b) - time(a));
      const page = rows.slice(offset, offset + limit);
      const next = offset + limit < rows.length ? String(offset + limit) : '';
      return { retCode: 0, retMsg: 'success', result: { rows: page, nextPageCursor: next } };
    },
    // Phase B transfers of a unified trading account (src/transfers/bybit.mjs), as Bybit answers them.
    async privateGetV5AccountInfo() {
      calls.push(['privateGetV5AccountInfo']);
      failing(s.error);
      return { retCode: 0, retMsg: 'OK', result: { unifiedMarginStatus: s.unifiedMarginStatus } };
    },
    async privateGetV5AssetTransferQueryAccountCoinBalance(params) {
      calls.push(['privateGetV5AssetTransferQueryAccountCoinBalance', params]);
      failing(s.error);
      return {
        retCode: 0,
        retMsg: 'success',
        result: { accountType: 'FUND', balance: { coin: 'USDT', transferBalance: s.fundTransferable } },
      };
    },
    async privateGetV5AccountWithdrawal(params) {
      calls.push(['privateGetV5AccountWithdrawal', params]);
      failing(s.error);
      return { retCode: 0, retMsg: 'success', result: { availableWithdrawal: s.unifiedTransferable } };
    },
    async privatePostV5AssetTransferInterTransfer(params) {
      calls.push(['privatePostV5AssetTransferInterTransfer', params]);
      failing(s.error);
      s.transfers.push({ ...params, status: 'SUCCESS' });
      return { retCode: 0, retMsg: 'success', result: { transferId: params.transferId, status: 'SUCCESS' } };
    },
    async privateGetV5AssetTransferQueryInterTransferList(params) {
      calls.push(['privateGetV5AssetTransferQueryInterTransferList', params]);
      failing(s.error);
      const list = s.transfers.filter((entry) => entry.transferId === params.transferId);
      return { retCode: 0, retMsg: 'success', result: { list, nextPageCursor: '' } };
    },
  };
}

/** A Bybit deposit record row. */
export function bybitDeposit({
  txID,
  amount = '2',
  status = 3,
  chain = 'BSC',
  depositType = '0',
  travelRuleStatus,
  successAt = Date.now(),
}) {
  return {
    coin: 'USDT',
    chain,
    amount,
    txID,
    status,
    toAddress: DEPOSIT_ADDRESS,
    tag: '',
    depositFee: '',
    successAt: String(successAt),
    confirmations: '20',
    txIndex: '0',
    blockHash: '0xabc',
    batchReleaseLimit: '-1',
    depositType,
    ...(travelRuleStatus === undefined ? {} : { travelRuleStatus }),
  };
}
