// KuCoin (Classic account) deposit-side reads for USDT on the configured EVM networks. The client
// is a ccxt `kucoin` instance (options.uta = false); fundkit calls the raw endpoints and decides on
// each field itself.
//
// Sources (read 2026-12-01): KuCoin's API specification as published in
// https://github.com/Kucoin/kucoin-universal-sdk/tree/main/spec/rest/api (openapi-spot-market.json:
// GET /api/v3/currencies/{currency}; openapi-account-deposit.json: GET /api/v3/deposit-addresses,
// GET /api/v1/deposits, x-api-permission "General"), https://www.kucoin.com/docs-new/api-3470141,
// and the announcement "KuCoin API Upgrade (2026-06-03)"
// (https://www.kucoin.com/announcement/es-announcement-of-kucoin-api-upgrade-2026-06-03), which
// added deposit statuses to the Classic deposit list.
//
// ccxt 4.5.95 reads deposit addresses from the v1 endpoint (kucoin.js fetchDepositAddress); fundkit
// reads the documented v3 endpoint instead.

import { checkRecipient } from '../address.mjs';
import { hold } from '../errors.mjs';
import {
  addressMissing,
  COIN,
  contractMatches,
  creditedAmount,
  historyIncomplete,
  historySearch,
  integerOf,
  lookupWindows,
  minimumFrom,
  noMemo,
  nowIso,
  only,
  probeKey,
  PROVISIONAL,
  requestBudget,
  requireType,
  rowsOf,
  statusFrom,
  typeProblem,
} from './common.mjs';
import { uaRequest } from '../transfers/kucoin-ua.mjs';
import { tracksWireTypes } from './wire.mjs';

const VENUE = 'KuCoin';
const MIN_FIELD = 'KuCoin currency chains[].depositMinSize';
const AMOUNT_FIELD = 'KuCoin deposit amount';
/**
 * GET /api/v1/deposits: `startAt`/`endAt` (ms), `currentPage`, `pageSize` ("Minimum is 10, maximum
 * is 500"), "Items are paginated and sorted to show the latest first". KuCoin documents no maximum
 * time range; fundkit asks for windows of under one day, which no limit KuCoin applies elsewhere
 * excludes.
 */
const HISTORY_MAX_DAYS = 1;
const HISTORY_PAGE = 500;
const HISTORY_MAX_PAGES = 20;
const HISTORY_MAX_REQUESTS = 120;
/** walletTxId as KuCoin writes it: the hash, then `@<output>` for some chains. */
const TXID_SUFFIX = /@.*$/;

/**
 * Deposit `status`: the spec's PROCESSING ("Deposit processing"), SUCCESS ("Deposit success"),
 * FAILURE ("Deposit fail"); WALLET_PROCESSING as ccxt 4.5.95 records it (in progress); and the
 * statuses of the 2026-06-03 upgrade, quoted: ROLLBACKING "Reversing deposit. Please wait.",
 * ROLLBACK "Deposit reversed. No funds have been credited to the account", WAIT_RISK_MGT /
 * WAIT_TRM_MGT "undergoing standard risk / compliance verification", RISK_MGT_REJECTED /
 * TRM_MGT_REJECTED "rejected after risk verification. Please contact support to submit required
 * information for review", PRE_SUCCESS "Funds have been credited to the account ahead of final
 * Block confirmation". PRE_SUCCESS is a provisional credit: pending until SUCCESS (follow-ups,
 * decision 1).
 */
const DEPOSIT_STATUS = Object.freeze({
  SUCCESS: ['credited', 'SUCCESS: deposit success'],
  PRE_SUCCESS: ['pending', 'PRE_SUCCESS: credited ahead of final block confirmation', PROVISIONAL],
  PROCESSING: ['pending', 'PROCESSING: deposit processing'],
  WALLET_PROCESSING: ['pending', 'WALLET_PROCESSING: deposit processing'],
  WAIT_TRM_MGT: ['held', 'WAIT_TRM_MGT: compliance verification; contact KuCoin support'],
  TRM_MGT_REJECTED: ['held', 'TRM_MGT_REJECTED: rejected after risk verification; contact KuCoin support'],
  WAIT_RISK_MGT: ['held', 'WAIT_RISK_MGT: risk verification; contact KuCoin support'],
  RISK_MGT_REJECTED: ['held', 'RISK_MGT_REJECTED: rejected after risk verification; contact KuCoin support'],
  ROLLBACKING: ['held', 'ROLLBACKING: reversing deposit'],
  ROLLBACK: ['failed', 'ROLLBACK: deposit reversed, nothing credited'],
  FAILURE: ['failed', 'FAILURE: deposit fail'],
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * `mode` (Phase B, decision 9): 'classic' (default), or 'uta' for a unified account, which reads
 * https://www.kucoin.com/docs-new/v2/rest/ua/deposit-address (GET /api/ua/v2/asset/deposit/address?currency=USDT:
 * rows {address, memo, chain (lowercase id), currency, contractAddress, toAccountType}; fundkit sends no chain,
 * since with one "the address for that network may be created") and
 * https://www.kucoin.com/docs-new/v2/rest/ua/deposit-history (GET /api/ua/v2/asset/deposit/history: data
 * {currentPage, pageSize, totalPage, items[] {currency, chain, status, amount, walletTxId}}), both signed by
 * fundkit (src/transfers/kucoin-ua.mjs). The UA history documents the status SUCCESS; the other statuses are
 * read with the Classic table. Not live-verified.
 */
export function createKucoinVenue(client, { mode = 'classic' } = {}) {
  const tracked = tracksWireTypes(client);
  const uta = mode === 'uta';
  /** One page of the deposit list: Classic GET /api/v1/deposits, or the UA v2 history. */
  const depositsPage = (params) =>
    uta ? uaRequest(client, 'GET', 'asset/deposit/history', params) : client.privateGetDeposits(params);

  /** The `data` of a KuCoin answer with code "200000", or a BAD_RESPONSE hold. */
  function dataOf(response, what) {
    if (!isObject(response) || response.code !== '200000') {
      throw hold(
        'BAD_RESPONSE',
        `KuCoin ${what} answered code ${JSON.stringify(response?.code ?? null)}, not "200000"`,
      );
    }
    return response.data;
  }

  function contractOk(network, row) {
    requireType(row, 'contractAddress', 'string', { tracked, optional: true, what: 'the KuCoin USDT chain' });
    const published = typeof row.contractAddress === 'string' && row.contractAddress !== '';
    if (published && !contractMatches(network, row, 'contractAddress', { tracked })) {
      throw hold(
        'CONTRACT_MISMATCH',
        `KuCoin ${network.ids.kucoin} USDT contract is not ${network.usdt} (${network.label})`,
      );
    }
    return published;
  }

  /** The UA v2 deposit address of the chain: exactly one row, its contract checked; `toAccountType` kept. */
  async function utaAddress(network, id) {
    const data = dataOf(
      await uaRequest(client, 'GET', 'asset/deposit/address', { currency: COIN }),
      'deposit addresses',
    );
    if (data === null || data === undefined) throw addressMissing(VENUE, network);
    const rows = rowsOf(data, 'the KuCoin deposit address list').filter(
      (row) => typeof row.chain === 'string' && row.chain.toLowerCase() === id && row.currency === COIN,
    );
    if (rows.length === 0) throw addressMissing(VENUE, network);
    const row = only(rows, `KuCoin USDT deposit address on ${id}`);
    contractOk(network, row);
    noMemo(row.memo, { venue: VENUE, field: 'memo', network });
    requireType(row, 'address', 'string', { tracked, what: 'the KuCoin deposit address row' });
    const creditsTo = typeProblem(row, 'toAccountType', 'string', { tracked }) ? null : row.toAccountType;
    const found = {
      address: checkRecipient(row.address, network),
      memo: null,
      source: `KuCoin GET /api/ua/v2/asset/deposit/address (chain ${id}, account ${row.toAccountType})`,
      readAt: nowIso(),
    };
    Object.defineProperty(found, 'creditsTo', { value: creditsTo, enumerable: false });
    return found;
  }

  return {
    exchange: 'kucoin',
    label: VENUE,

    async keyCheck() {
      await probeKey(
        VENUE,
        'the "General" permission (and "Universal/Flex Transfer" and "Futures" for transfers between accounts)',
        () => depositsPage({ currency: COIN, currentPage: 1, pageSize: 10 }),
        { passphrase: true },
      );
    },

    async networkStatus(network) {
      const id = network.ids.kucoin;
      const data = dataOf(await client.publicGetCurrenciesCurrency({ currency: COIN }), 'currency');
      if (!isObject(data) || data.currency !== COIN) {
        throw hold('BAD_RESPONSE', 'the KuCoin currency answer is not USDT');
      }
      const row = only(
        rowsOf(data.chains, 'the KuCoin USDT chains').filter((entry) => entry.chainId === id),
        `KuCoin USDT chain ${id}`,
      );
      const published = contractOk(network, row);
      const flagProblem = typeProblem(row, 'isDepositEnabled', 'boolean', { tracked });
      if (flagProblem) {
        throw hold(
          'DEPOSIT_FLAG_UNREADABLE',
          `KuCoin isDepositEnabled for USDT on ${network.label} is ${JSON.stringify(row.isDepositEnabled ?? null)} ` +
            `(${flagProblem}), not true or false, so fundkit cannot tell whether deposits are open there; it holds`,
        );
      }
      // needTag: "Need for memo/tag or not" (boolean).
      requireType(row, 'needTag', 'boolean', { tracked, optional: true, what: 'the KuCoin USDT chain' });
      if (row.needTag === true) noMemo('required', { venue: VENUE, field: 'needTag', network });
      const minimum =
        row.depositMinSize === null
          ? { known: false, value: null, field: MIN_FIELD }
          : minimumFrom(row, MIN_FIELD, { venue: VENUE, network, tracked, key: 'depositMinSize' });
      const extra = published ? {} : { contractUnconfirmed: true };
      if (row.isDepositEnabled === false) {
        return {
          enabled: false,
          reason: `KuCoin has USDT deposits on ${network.label} disabled now`,
          minimum,
          dust: null,
          ...extra,
        };
      }
      return { enabled: true, minimum, dust: null, ...extra };
    },

    /** GET /api/v3/deposit-addresses?currency=USDT&chain=<chainId>: exactly one row of the chain. */
    async depositAddress(network) {
      const id = network.ids.kucoin;
      if (uta) return utaAddress(network, id);
      const data = dataOf(
        await client.privateGetDepositAddresses({ currency: COIN, chain: id, version: 'v3' }),
        'deposit addresses',
      );
      if (data === null || data === undefined) throw addressMissing(VENUE, network);
      const rows = rowsOf(data, 'the KuCoin deposit address list').filter(
        (row) => row.chainId === id && row.currency === COIN,
      );
      if (rows.length === 0) throw addressMissing(VENUE, network);
      const row = only(rows, `KuCoin USDT deposit address on ${id}`);
      contractOk(network, row);
      noMemo(row.memo, { venue: VENUE, field: 'memo', network });
      requireType(row, 'address', 'string', { tracked, what: 'the KuCoin deposit address row' });
      // `to`: the account the address credits (Phase B, decision 7).
      const creditsTo = typeProblem(row, 'to', 'string', { tracked }) ? null : row.to;
      const found = {
        address: checkRecipient(row.address, network),

        memo: null,
        source: `KuCoin GET /api/v3/deposit-addresses (chain ${id}, account ${row.to})`,
        readAt: nowIso(),
      };
      // Off the enumerable fields: the address as the plan records it is unchanged.
      Object.defineProperty(found, 'creditsTo', { value: creditsTo, enumerable: false });
      return found;
    },

    /**
     * The deposit with this hash; null only after a complete search of [since, until] in windows of
     * under one day, each read page by page (`totalPage`). Incomplete (HISTORY_INCOMPLETE): a
     * `walletTxId` that is not a string (null is an internal transfer and is skipped), a page
     * without a readable `totalPage`, a window's page cap reached, or the request budget used up.
     */
    async findDeposit(network, txHash, { since, until } = {}) {
      const windows = lookupWindows(since, HISTORY_MAX_DAYS, until);
      const budget = requestBudget(VENUE, HISTORY_MAX_REQUESTS);
      const search = historySearch(txHash, 'walletTxId', { tracked, suffix: TXID_SUFFIX });
      const of = (i) => `search interval ${i + 1} of ${windows.length}`;
      let row;
      let incomplete = null;
      for (let i = 0; !row && i < windows.length; i += 1) {
        const { startTime, endTime } = windows[i];
        const range = startTime === undefined ? {} : { startAt: startTime, endAt: endTime };
        for (let page = 1; !row; page += 1) {
          if (page > HISTORY_MAX_PAGES) {
            incomplete ??= `${HISTORY_MAX_PAGES} pages of ${of(i)} were read and more remain`;
            break;
          }
          budget.take(`page ${page} of ${of(i)}`);
          const data = dataOf(
            await depositsPage({
              currency: COIN,
              ...range,
              currentPage: page,
              pageSize: HISTORY_PAGE,
            }),
            'deposit list',
          );
          if (!isObject(data)) throw hold('BAD_RESPONSE', 'the KuCoin deposit list has no data object');
          const items = rowsOf(data.items, 'the KuCoin deposit list items');
          // Internal transfers carry walletTxId null: they are not on-chain deposits.
          row = search.look(items.filter((entry) => entry.walletTxId !== null));
          const pages = typeProblem(data, 'totalPage', 'integer', { tracked })
            ? undefined
            : integerOf(data.totalPage);
          if (pages === undefined) {
            incomplete ??= `${of(i)}: totalPage is ${JSON.stringify(data.totalPage ?? null)}, so fundkit cannot tell whether more pages remain`;
            break;
          }
          if (page >= pages) break;
        }
      }
      if (!row) {
        if (incomplete) throw historyIncomplete(VENUE, incomplete);
        const unreadable = search.unreadable();
        if (unreadable) throw historyIncomplete(VENUE, unreadable);
        return search.none();
      }
      const what = 'the KuCoin deposit record';
      requireType(row, 'status', 'string', { tracked, what });
      requireType(row, 'currency', 'string', { tracked, what });
      requireType(row, 'chain', 'string', { tracked, what });
      if (row.currency !== COIN) {
        throw hold('BAD_RESPONSE', `${what} is for ${JSON.stringify(row.currency)}, not USDT`);
      }
      const { status, text, raw, provisional } = statusFrom(DEPOSIT_STATUS, row.status, row.status, VENUE);
      return {
        status,
        ...creditedAmount(row, AMOUNT_FIELD, { venue: VENUE, tracked }),
        network: row.chain,
        exchangeStatus: { raw, text },
        ...(provisional ? { provisional } : {}),
      };
    },
  };
}
