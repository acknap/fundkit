// Bitget (Classic account) deposit-side reads for USDT on the configured EVM networks (API v2). The
// client is a ccxt `bitget` instance; fundkit calls the raw endpoints and decides on each field.
//
// Sources (read 2026-12-01): https://www.bitget.com/api-doc/spot/market/Get-Coin-List,
// https://www.bitget.com/api-doc/spot/account/Get-Deposit-Address,
// https://www.bitget.com/api-doc/spot/wallet/Get-Deposit-Record (rendered by script; their field
// lists as published in the bitget-api SDK types, https://unpkg.com/bitget-api@3.1.7/llms.txt:
// SpotCoinChainV2, SpotDepositAddressV2, GetSpotDepositRecordRequestV2, SpotDepositRecordV2), the
// Bitget changelog (2026-06-16: the deposit record `chain` matches the coins endpoint's `chain`),
// and the live response examples ccxt 4.5.95 records in js/src/bitget.js (flags such as
// `rechargeable` and `needTag` sent as the strings "true"/"false").
//
// Network ids: `chain` BEP20 and ArbitrumOne. ccxt 4.5.95 maps BEP20 to "BSC" for the deposit
// address (bitget.js options.networks), which is not Bitget's id, so ccxt's unified read is not used.

import { checkRecipient } from '../address.mjs';
import { hold } from '../errors.mjs';
import {
  addressMissing,
  COIN,
  contractMatches,
  creditedAmount,
  historyIncomplete,
  historySearch,
  lookupWindows,
  minimumFrom,
  noMemo,
  nowIso,
  only,
  probeKey,
  requestBudget,
  requireType,
  rowsOf,
  statusFrom,
  typeProblem,
} from './common.mjs';
import { tracksWireTypes } from './wire.mjs';

const VENUE = 'Bitget';
const MIN_FIELD = 'Bitget coins chains[].minDepositAmount';
const AMOUNT_FIELD = 'Bitget deposit record size';
/**
 * Deposit records: `startTime` and `endTime` required, `idLessThan` ("the orderId of the last
 * record of the previous page"), `limit` up to 100, newest first. Windows of under 90 days (the
 * window ccxt 4.5.95 uses for Classic accounts: bitget.js fetchDeposits, "else 90 days").
 */
const RECORDS_MAX_DAYS = 90;
const RECORDS_PAGE = 100;
const RECORDS_MAX_PAGES = 20;
const RECORDS_MAX_REQUESTS = 60;

/** Deposit record `status`: "success", "pending", "fail". */
const DEPOSIT_STATUS = Object.freeze({
  success: ['credited', 'success'],
  pending: ['pending', 'pending'],
  fail: ['failed', 'fail'],
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * `mode` (Phase B, decision 9): 'classic' (default) reads the v2 wallet endpoints; 'uta' (a unified trading
 * account) the v3 ones, https://www.bitget.com/docs/catalog/account/deposit-withdrawal (read 2026-12-11):
 * GET /api/v3/account/deposit-address (coin, chain): {address, chain, coin, tag}; GET
 * /api/v3/account/deposit-records (startTime and endTime required, coin, limit up to 100, cursor "the smallest
 * orderId" of the previous page): {orderId, recordId ("For on_chain deposits it holds the on-chain hash"),
 * coin, dest, size, status pending / success / fail, chain}. UTA mgt. (read). Not live-verified.
 */
export function createBitgetVenue(client, { mode = 'classic' } = {}) {
  const tracked = tracksWireTypes(client);
  const uta = mode === 'uta';
  /** The deposit records page: v2 pages with `idLessThan`, v3 with `cursor` (the same last orderId). */
  const records = ({ idLessThan, ...params }) =>
    uta
      ? client.privateUtaGetV3AccountDepositRecords({
          ...params,
          ...(idLessThan ? { cursor: idLessThan } : {}),
        })
      : client.privateSpotGetV2SpotWalletDepositRecords({ ...params, ...(idLessThan ? { idLessThan } : {}) });

  /** The `data` of a Bitget answer with code "00000", or a BAD_RESPONSE hold. */
  function dataOf(response, what) {
    if (!isObject(response) || response.code !== '00000') {
      throw hold(
        'BAD_RESPONSE',
        `Bitget ${what} answered code ${JSON.stringify(response?.code ?? null)}, not "00000"`,
      );
    }
    return response.data;
  }

  /** A Bitget flag: the JSON boolean, or the string "true"/"false" Bitget sends; anything else is null. */
  function flagOf(row, key) {
    if (!typeProblem(row, key, 'boolean', { tracked })) return row[key];
    if (!typeProblem(row, key, 'string', { tracked }) && (row[key] === 'true' || row[key] === 'false')) {
      return row[key] === 'true';
    }
    return null;
  }

  return {
    exchange: 'bitget',
    label: VENUE,

    async keyCheck() {
      const now = Date.now();
      await probeKey(
        VENUE,
        'the wallet read permission (and "Transfer", or "UTA mgt." read & write in a unified account, for transfers between accounts)',
        () => records({ coin: COIN, startTime: now - 60 * 60_000, endTime: now, limit: 1 }),
        { passphrase: true },
      );
    },

    async networkStatus(network) {
      const id = network.ids.bitget;
      const coins = rowsOf(
        dataOf(await client.publicSpotGetV2SpotPublicCoins({ coin: COIN }), 'coins'),
        'the Bitget coin list',
      );
      const coin = only(
        coins.filter((entry) => entry.coin === COIN),
        'USDT entry in the Bitget coin list',
      );
      const row = only(
        rowsOf(coin.chains, 'the Bitget USDT chains').filter((entry) => entry.chain === id),
        `Bitget USDT chain ${id}`,
      );
      requireType(row, 'contractAddress', 'string', {
        tracked,
        optional: true,
        what: 'the Bitget USDT chain',
      });
      const published = typeof row.contractAddress === 'string' && row.contractAddress !== '';
      if (published && !contractMatches(network, row, 'contractAddress', { tracked })) {
        throw hold(
          'CONTRACT_MISMATCH',
          `Bitget ${id} USDT contract is not ${network.usdt} (${network.label})`,
        );
      }
      const open = flagOf(row, 'rechargeable');
      if (open === null) {
        throw hold(
          'DEPOSIT_FLAG_UNREADABLE',
          `Bitget rechargeable for USDT on ${network.label} is ${JSON.stringify(row.rechargeable ?? null)}, not true ` +
            'or false, so fundkit cannot tell whether deposits are open there; it holds',
        );
      }
      const tag = row.needTag === undefined ? false : flagOf(row, 'needTag');
      if (tag !== false) {
        noMemo(tag === null ? 'unreadable' : 'required', { venue: VENUE, field: 'needTag', network });
      }
      const minimum = minimumFrom(row, MIN_FIELD, {
        venue: VENUE,
        network,
        tracked,
        key: 'minDepositAmount',
        blankUnknown: true,
      });
      const extra = published ? {} : { contractUnconfirmed: true };
      if (!open) {
        return {
          enabled: false,
          reason: `Bitget has USDT deposits on ${network.label} disabled now`,
          minimum,
          dust: null,
          ...extra,
        };
      }
      return { enabled: true, minimum, dust: null, ...extra };
    },

    /** GET /api/v2/spot/wallet/deposit-address?coin=USDT&chain=<id>: one address object. */
    async depositAddress(network) {
      const id = network.ids.bitget;
      const data = dataOf(
        uta
          ? await client.privateUtaGetV3AccountDepositAddress({ coin: COIN, chain: id })
          : await client.privateSpotGetV2SpotWalletDepositAddress({ coin: COIN, chain: id }),
        'deposit address',
      );
      if (!isObject(data)) throw addressMissing(VENUE, network);
      if (data.coin !== COIN) {
        throw hold(
          'WRONG_COIN',
          `the Bitget deposit address is for ${JSON.stringify(data.coin ?? null)}, not USDT`,
        );
      }
      // The echoed chain, compared case-insensitively (repair round 1, item 6); an empty or missing
      // echo does not identify the chain and holds.
      if (typeof data.chain !== 'string' || data.chain.toLowerCase() !== id.toLowerCase()) {
        throw hold(
          'WRONG_CHAIN',
          `the Bitget deposit address is for chain ${JSON.stringify(data.chain ?? null)}, not ${id}`,
        );
      }
      if (data.address === undefined || data.address === null || data.address === '') {
        throw addressMissing(VENUE, network);
      }
      requireType(data, 'address', 'string', { tracked, what: 'the Bitget deposit address' });
      noMemo(data.tag, { venue: VENUE, field: 'tag', network });
      return {
        address: checkRecipient(data.address, network),
        memo: null,
        source: `Bitget GET ${uta ? '/api/v3/account/deposit-address' : '/api/v2/spot/wallet/deposit-address'} (chain ${id})`,
        readAt: nowIso(),
      };
    },

    /**
     * The deposit with this hash (`tradeId`); null only after a complete search of [since, until]
     * in windows of under 90 days, each paged by `idLessThan`. Incomplete (HISTORY_INCOMPLETE): a
     * `tradeId` that is not a string, a full page whose last record has no `orderId` string, a
     * window's page cap reached, or the request budget used up.
     */
    async findDeposit(network, txHash, { since, until = Date.now() } = {}) {
      const start = Number.isFinite(since) ? since : until - RECORDS_MAX_DAYS * 24 * 60 * 60_000 + 60_000;
      const windows = lookupWindows(start, RECORDS_MAX_DAYS, until);
      const budget = requestBudget(VENUE, RECORDS_MAX_REQUESTS);
      const search = historySearch(txHash, uta ? 'recordId' : 'tradeId', { tracked });
      const of = (i) => `search interval ${i + 1} of ${windows.length}`;
      let row;
      let incomplete = null;
      for (let i = 0; !row && i < windows.length; i += 1) {
        let cursor;
        for (let page = 1; !row; page += 1) {
          if (page > RECORDS_MAX_PAGES) {
            incomplete ??= `${RECORDS_MAX_PAGES} pages of ${of(i)} were read and more may remain`;
            break;
          }
          budget.take(`page ${page} of ${of(i)}`);
          const rows = rowsOf(
            dataOf(
              await records({
                coin: COIN,
                ...windows[i],
                limit: RECORDS_PAGE,
                ...(cursor ? { idLessThan: cursor } : {}),
              }),
              'deposit records',
            ),
            'the Bitget deposit records page',
          );
          row = search.look(rows);
          if (row || rows.length < RECORDS_PAGE) break;
          const last = rows.at(-1);
          if (typeProblem(last, 'orderId', 'string', { tracked }) || last.orderId === '') {
            incomplete ??= `${of(i)}: a full page ends with a record whose orderId cannot be the next cursor`;
            break;
          }
          cursor = last.orderId;
        }
      }
      if (!row) {
        if (incomplete) throw historyIncomplete(VENUE, incomplete);
        const unreadable = search.unreadable();
        if (unreadable) throw historyIncomplete(VENUE, unreadable);
        return search.none();
      }
      const what = 'the Bitget deposit record';
      requireType(row, 'status', 'string', { tracked, what });
      requireType(row, 'coin', 'string', { tracked, what });
      requireType(row, 'chain', 'string', { tracked, what });
      if (row.coin !== COIN) {
        throw hold('BAD_RESPONSE', `${what} is for ${JSON.stringify(row.coin)}, not USDT`);
      }
      const { status, text, raw } = statusFrom(DEPOSIT_STATUS, row.status, row.status, VENUE);
      return {
        status,
        ...creditedAmount(row, AMOUNT_FIELD, { venue: VENUE, tracked, key: 'size' }),
        network: row.chain,
        exchangeStatus: { raw, text },
      };
    },
  };
}
