// MEXC deposit-side reads for USDT on the configured EVM networks (Spot V3 capital endpoints). The
// client is a ccxt `mexc` instance; fundkit calls the raw endpoints and decides on each field.
//
// Source (read 2026-12-01): https://mexcdevelop.github.io/apidocs/spot_v3_en/ ("Query the currency
// information", "Deposit Address (supporting network)", "Deposit History (supporting network)");
// every one of them needs the key permission SPOT_WITHDRAW_READ (a read permission).
//
// The network: a currency-config row carries the network id in `netWork` (BSC, ARB) and a display
// name in `network` ("BNB Smart Chain(BEP20)"). Deposit address rows carry only `network`, so they
// are matched by the config row's own `network` value (never by a name fundkit derives); ccxt's
// parser reads `netWork` there and is not used.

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
  unknownMinimum,
} from './common.mjs';
import { tracksWireTypes } from './wire.mjs';

const VENUE = 'MEXC';
const MIN_FIELD = 'MEXC publishes no per-network deposit minimum';
const AMOUNT_FIELD = 'MEXC deposit history amount';
/**
 * Deposit history: "default return the records of the last 7 days. Ensure that the default
 * timestamp of 'startTime' and 'endTime' does not exceed 7 days. can query 90 days data at most";
 * `limit` "default:1000,max:1000"; no offset and no transaction-hash filter. A window that returns
 * a full page without the match is incomplete.
 */
const HISTORY_MAX_DAYS = 7;
const HISTORY_REACH_MS = 90 * 24 * 60 * 60_000 - 10 * 60_000;
const HISTORY_PAGE = 1000;
const HISTORY_MAX_REQUESTS = 20;
/** txId as MEXC writes it for EVM chains: the hash, then `:<output index>` (as in Binance-style APIs). */
const TXID_SUFFIX = /:\d+$/;

/**
 * Deposit `status`: "1:SMALL, 2:TIME_DELAY, 3:LARGE_DELAY, 4:PENDING, 5:SUCCESS, 6:AUDITING,
 * 7:REJECTED, 8:REFUND, 9:PRE_SUCCESS, 10:INVALID, 11:RESTRICTED, 12:COMPLETED".
 * SMALL (below the minimum), AUDITING, REFUND and RESTRICTED wait for MEXC or the owner: held.
 * PRE_SUCCESS is a provisional credit: pending until SUCCESS or COMPLETED (follow-ups, decision 1).
 */
const DEPOSIT_STATUS = Object.freeze({
  1: ['held', '1: SMALL (below the deposit minimum)'],
  2: ['pending', '2: TIME_DELAY'],
  3: ['pending', '3: LARGE_DELAY'],
  4: ['pending', '4: PENDING'],
  5: ['credited', '5: SUCCESS'],
  6: ['held', '6: AUDITING'],
  7: ['failed', '7: REJECTED'],
  8: ['held', '8: REFUND'],
  9: ['pending', '9: PRE_SUCCESS', PROVISIONAL],
  10: ['failed', '10: INVALID'],
  11: ['held', '11: RESTRICTED'],
  12: ['credited', '12: COMPLETED'],
});

export function createMexcVenue(client) {
  const tracked = tracksWireTypes(client);

  /** The USDT currency-config row whose `netWork` is the network id, contract checked. */
  async function configRow(network) {
    const id = network.ids.mexc;
    const coins = rowsOf(await client.spotPrivateGetCapitalConfigGetall(), 'the MEXC currency list');
    const coin = only(
      coins.filter((entry) => entry.coin === COIN),
      'USDT entry in the MEXC currency list',
    );
    return only(
      rowsOf(coin.networkList, 'the MEXC USDT networkList').filter((row) => row.netWork === id),
      `MEXC USDT network ${id}`,
    );
  }

  /**
   * Whether a history record's `coin` names USDT on the plan's chain (repair round 1, item 5): the
   * history rows ccxt 4.5.95 records carry `<COIN>-<network>` ("USDC-TRX"), so "USDT", or
   * "USDT-<suffix>" whose suffix is the plan's `netWork` id or its config row's `network` name; the
   * whole value is case-insensitive (repair round 2, item 2), in ASCII letters only, so that `ſ`,
   * `ı` or `ﬀ` never fold into an ASCII letter (follow-ups, decision 8). The config row is read
   * only when the suffix is not the id.
   */
  async function usdtOnPlanChain(raw, network) {
    const coin = asciiUpper(raw);
    if (coin === COIN) return true;
    if (!coin.startsWith(`${COIN}-`)) return false;
    const suffix = asciiLower(coin.slice(COIN.length + 1));
    if (suffix === '') return false;
    if (suffix === asciiLower(network.ids.mexc)) return true;
    const config = await configRow(network);
    return typeof config.network === 'string' && suffix === asciiLower(config.network);
  }

  return {
    exchange: 'mexc',
    label: VENUE,

    async keyCheck() {
      await probeKey(
        VENUE,
        'the SPOT_WITHDRAW_READ permission (a read permission; SPOT_TRANSFER_WRITE/READ for transfers between accounts)',
        () => client.spotPrivateGetCapitalDepositHisrec({ coin: COIN, limit: 1 }),
      );
    },

    async networkStatus(network) {
      const row = await configRow(network);
      requireType(row, 'contract', 'string', { tracked, optional: true, what: 'the MEXC USDT network row' });
      const published = typeof row.contract === 'string' && row.contract !== '';
      if (published && !contractMatches(network, row, 'contract', { tracked })) {
        throw hold(
          'CONTRACT_MISMATCH',
          `MEXC ${network.ids.mexc} USDT contract is not ${network.usdt} (${network.label})`,
        );
      }
      const flagProblem = typeProblem(row, 'depositEnable', 'boolean', { tracked });
      if (flagProblem) {
        throw hold(
          'DEPOSIT_FLAG_UNREADABLE',
          `MEXC depositEnable for USDT on ${network.label} is ${JSON.stringify(row.depositEnable ?? null)} ` +
            `(${flagProblem}), not true or false, so fundkit cannot tell whether deposits are open there; it holds`,
        );
      }
      const minimum = unknownMinimum(MIN_FIELD);
      const extra = published ? {} : { contractUnconfirmed: true };
      if (row.depositEnable === false) {
        return {
          enabled: false,
          reason: `MEXC has USDT deposits on ${network.label} disabled now`,
          minimum,
          dust: null,
          ...extra,
        };
      }
      return { enabled: true, minimum, dust: null, ...extra };
    },

    /** The address row whose `network` is the config row's `network`, exactly one. */
    async depositAddress(network) {
      const config = await configRow(network);
      requireType(config, 'network', 'string', { tracked, what: 'the MEXC USDT network row' });
      const rows = rowsOf(
        await client.spotPrivateGetCapitalDepositAddress({ coin: COIN, network: config.network }),
        'the MEXC deposit address list',
      ).filter((row) => row.coin === COIN && row.network === config.network);
      if (rows.length === 0) throw addressMissing(VENUE, network);
      const row = only(rows, `MEXC USDT deposit address on ${config.network}`);
      noMemo(row.memo, { venue: VENUE, field: 'memo', network });
      requireType(row, 'address', 'string', { tracked, what: 'the MEXC deposit address row' });
      return {
        address: checkRecipient(row.address, network),
        memo: null,
        source: `MEXC GET /api/v3/capital/deposit/address (network ${JSON.stringify(config.network)})`,
        readAt: nowIso(),
      };
    },

    /**
     * The deposit record with this hash; null only after a complete search of [since, until] in
     * windows of under 7 days. Incomplete (HISTORY_INCOMPLETE): part of [since, until] lies beyond
     * the 90 days MEXC can query, a window returned a full page (1000 records) without the match,
     * a row's `txId` is not a string, or the request budget ran out.
     */
    async findDeposit(network, txHash, { since, until = Date.now() } = {}) {
      const reach = until - HISTORY_REACH_MS;
      const start = Number.isFinite(since) ? Math.max(since, reach) : reach;
      const windows = lookupWindows(start, HISTORY_MAX_DAYS, until);
      const budget = requestBudget(VENUE, HISTORY_MAX_REQUESTS);
      const search = historySearch(txHash, 'txId', { tracked, suffix: TXID_SUFFIX });
      let row;
      let full = null;
      for (let i = 0; !row && i < windows.length; i += 1) {
        budget.take(`search interval ${i + 1} of ${windows.length}`);
        const rows = rowsOf(
          await client.spotPrivateGetCapitalDepositHisrec({ coin: COIN, ...windows[i], limit: HISTORY_PAGE }),
          'the MEXC deposit history page',
        );
        row = search.look(rows);
        if (!row && rows.length >= HISTORY_PAGE) {
          full ??= `search interval ${i + 1} of ${windows.length} returned a full page of ${rows.length} records, and MEXC offers no next page`;
        }
      }
      if (!row) {
        if (Number.isFinite(since) && since < reach) {
          throw historyIncomplete(
            VENUE,
            'part of the plan lifetime is older than the 90 days MEXC can query',
          );
        }
        if (full) throw historyIncomplete(VENUE, full);
        const unreadable = search.unreadable();
        if (unreadable) throw historyIncomplete(VENUE, unreadable);
        return search.none();
      }
      const what = 'the MEXC deposit record';
      requireType(row, 'status', 'integer', { tracked, what });
      requireType(row, 'coin', 'string', { tracked, what });
      requireType(row, 'network', 'string', { tracked, what });
      if (!(await usdtOnPlanChain(row.coin, network))) {
        throw hold(
          'BAD_RESPONSE',
          `${what} is for ${JSON.stringify(row.coin)}, not USDT or USDT-<${network.ids.mexc}> (${network.label})`,
        );
      }
      const { status, text, raw, provisional } = statusFrom(
        DEPOSIT_STATUS,
        integerOf(row.status),
        row.status,
        VENUE,
      );
      return {
        status,
        ...creditedAmount(row, AMOUNT_FIELD, { venue: VENUE, tracked }),
        network: row.network,
        exchangeStatus: { raw, text },
        ...(provisional ? { provisional } : {}),
      };
    },
  };
}

/** `text` with its ASCII letters a-z in upper case; every other character unchanged. */
function asciiUpper(text) {
  return text.replace(/[a-z]+/g, (letters) => letters.toUpperCase());
}

/** `text` with its ASCII letters A-Z in lower case; every other character unchanged. */
function asciiLower(text) {
  return text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}
