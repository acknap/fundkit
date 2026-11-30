// Fake ccxt-like exchange clients with the response shapes of Binance and Bybit (as ccxt 4.5.85
// returns them for the calls fundkit makes). No test contacts a real exchange.

import { NETWORKS } from '../src/networks.mjs';

export const DEPOSIT_ADDRESS = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';

function failing(error) {
  if (error) throw Object.assign(new Error(error.message ?? 'fake exchange error'), error);
}

/**
 * A fake Binance client. `state` fields (all optional) change its answers:
 * networks: {bsc: {depositEnable, contractAddress, sameAddress, busy, depositMin?}, arbitrum: ...}
 * address: the deposit address (both reads), addressListAddress / gatedAddress: override one read
 * tag: the address tag; deposits: rows for sapiGetCapitalDepositHisrec; restrictions: key check.
 */
export function fakeBinanceClient(state = {}) {
  const calls = [];
  const s = {
    restrictions: { enableReading: true, ipRestrict: true },
    networks: { bsc: { depositEnable: true }, arbitrum: { depositEnable: true } },
    address: DEPOSIT_ADDRESS,
    tag: '',
    deposits: [],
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
    async sapiGetCapitalDepositAddressList(params) {
      calls.push(['sapiGetCapitalDepositAddressList', params]);
      failing(s.error);
      return [
        { coin: 'USDT', address: '0x00000000000000000000000000000000000000AA', tag: '', isDefault: 0 },
        { coin: 'USDT', address: s.addressListAddress ?? s.address, tag: s.tag, isDefault: 1 },
      ].filter(() => networkFor(params.network));
    },
    async sapiGetCapitalDepositHisrec(params) {
      calls.push(['sapiGetCapitalDepositHisrec', params]);
      failing(s.error);
      return s.deposits;
    },
  };
}

/** A Binance deposit history row. */
export function binanceDeposit({ txId, amount = '2', status = 1, network = 'BSC', travelRuleStatus = 0 }) {
  return {
    id: '769800519366885376',
    amount,
    coin: 'USDT',
    network,
    status,
    address: DEPOSIT_ADDRESS,
    addressTag: '',
    txId,
    insertTime: 1_700_000_000_000,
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
    async privateGetV5AssetDepositQueryRecord(params) {
      calls.push(['privateGetV5AssetDepositQueryRecord', params]);
      failing(s.error);
      return { retCode: 0, retMsg: 'success', result: { rows: s.deposits, nextPageCursor: '' } };
    },
  };
}

/** A Bybit deposit record row. */
export function bybitDeposit({ txID, amount = '2', status = 3, chain = 'BSC' }) {
  return {
    coin: 'USDT',
    chain,
    amount,
    txID,
    status,
    toAddress: DEPOSIT_ADDRESS,
    tag: '',
    depositFee: '',
    successAt: '1700000000000',
    confirmations: '20',
    txIndex: '0',
    blockHash: '0xabc',
    batchReleaseLimit: '-1',
    depositType: '0',
  };
}
