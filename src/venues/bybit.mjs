// Bybit deposit-side reads for USDT on the configured EVM networks. The client is a ccxt `bybit`
// instance (or a test fake with the same methods). Bybit gives deposit addresses only to
// main-account keys.

import { checkRecipient } from '../address.mjs';
import { hold } from '../errors.mjs';
import {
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
  requestBudget,
  requireType,
  rowsOf,
  typeProblem,
} from './common.mjs';
import { tracksWireTypes } from './wire.mjs';

const VENUE = 'Bybit';
const MIN_FIELD = 'Bybit coin info chains[].depositMin';
const AMOUNT_FIELD = 'Bybit deposit record amount';
/**
 * Deposit records (https://bybit-exchange.github.io/docs/v5/asset/deposit/deposit-record): filters
 * `txID`, `startTime`/`endTime` ("endTime - startTime should be less than 30 days"; default: the
 * last 30 days), pages of `limit` [1, 50] chained by `cursor` = `nextPageCursor`.
 */
const RECORDS_MAX_DAYS = 30;
const RECORDS_PAGE = 50;
const RECORDS_MAX_PAGES = 40;
/**
 * The most requests one deposit-record search makes, over all its windows (G4): a `txID` query and
 * one page in each of 60 windows (almost five years of sparse history since the plan), or one
 * window's whole 40-page cap with room to spare. ccxt spaces the requests by its rate limit.
 */
const RECORDS_MAX_REQUESTS = 120;

/**
 * Deposit record `status` values (depositStatus), from the official docs:
 * https://bybit-exchange.github.io/docs/v5/enum#depositstatus
 * 0 unknown, 1 toBeConfirmed, 2 processing, 3 success, 4 deposit failed, 7 rollback processing,
 * 70011 deposit rolled back, 70012 deposit remains successful after rollback review,
 * 70013 deposit rollback fail, 10011 pending to be credited to funding pool,
 * 10012 credited to funding pool successfully.
 * None of them means "waiting for the account owner", so none maps to held by itself; the
 * compliance fields below can hold a deposit whatever its status.
 */
const DEPOSIT_STATUS = Object.freeze({
  0: ['pending', 'unknown'],
  1: ['pending', 'toBeConfirmed'],
  2: ['pending', 'processing'],
  3: ['credited', 'success'],
  4: ['failed', 'deposit failed'],
  7: ['pending', 'rollback processing'],
  10011: ['pending', 'pending to be credited to funding pool'],
  10012: ['credited', 'credited to funding pool successfully'],
  70011: ['failed', 'deposit rolled back'],
  70012: ['credited', 'deposit remains successful after rollback review'],
  70013: ['pending', 'deposit rollback fail'],
});

/**
 * Compliance fields of a deposit record, quoted from the official docs:
 * https://bybit-exchange.github.io/docs/v5/asset/deposit/deposit-record
 * depositType 10, 20, 50 and travelRuleStatus 1, 2, 3 each stop or delay the credit until Bybit or
 * the account owner acts, so the deposit is held whatever its `status` says, with Bybit's own text.
 * depositType 0 ("normal deposit") and travelRuleStatus 0 ("Approved") keep the status mapping.
 */
const DEPOSIT_TYPE_HOLD = Object.freeze({
  10: 'depositType 10: "the deposit reaches daily deposit limit"',
  20: 'depositType 20: "hit AML deposit, please go to web to submit materials"',
  50: 'depositType 50: "The deposit has been blocked due to an account or compliance restriction, pls go to web to withdraw the funds"',
});
const TRAVEL_RULE_HOLD = Object.freeze({
  1: 'travelRuleStatus 1: "CollectInfo — counterparty info required, re-submit questionnaire"',
  2: 'travelRuleStatus 2: "Pending — under review, poll the deposit query endpoint"',
  3: 'travelRuleStatus 3: "Rejected — rejected or failed (including cancelled)"',
});

export function bybitDepositStatus(row) {
  const raw = row.status;
  const known = DEPOSIT_STATUS[integerOf(raw)] ?? [
    'pending',
    `undocumented Bybit status ${JSON.stringify(raw)}`,
  ];
  const holds = [
    DEPOSIT_TYPE_HOLD[String(row.depositType)],
    TRAVEL_RULE_HOLD[integerOf(row.travelRuleStatus)],
  ].filter(Boolean);
  if (holds.length > 0) return { status: 'held', text: `${known[1]}; ${holds.join('; ')}`, raw };
  return { status: known[0], text: known[1], raw };
}

export function createBybitVenue(client) {
  const tracked = tracksWireTypes(client);

  /**
   * The `result` object of a Bybit answer with retCode 0. retCode is documented as a JSON integer:
   * ccxt hands it over as the string "0" when it re-quoted the response's numbers (a response holding
   * an integer above 2^53; see wire.mjs). Success is only the integer 0 or the string "0" (follow-ups,
   * decision 15): "00" is not, nor is anything else (0.0, "abc").
   */
  function ok(response, what) {
    const code = response?.retCode;
    const typed =
      response !== null &&
      typeof response === 'object' &&
      !typeProblem(response, 'retCode', 'integer', { tracked });
    if (!typed || (code !== 0 && code !== '0')) {
      throw hold(
        'BAD_RESPONSE',
        `Bybit ${what} answered retCode ${JSON.stringify(code ?? null)}` +
          (typed ? '' : ` (${typeProblem(response ?? {}, 'retCode', 'integer', { tracked })})`),
      );
    }
    const { result } = response;
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      throw hold('BAD_RESPONSE', `Bybit ${what} answered retCode 0 without a result object`);
    }
    return result;
  }

  async function chainRow(network) {
    const result = ok(await client.privateGetV5AssetCoinQueryInfo({ coin: COIN }), 'coin info');
    const coin = only(
      rowsOf(result.rows, 'the Bybit coin info rows').filter((row) => row.coin === COIN),
      'USDT row in the Bybit coin info',
    );
    const row = only(
      rowsOf(coin.chains, 'the Bybit USDT chains').filter((chain) => chain.chain === network.ids.bybit),
      `Bybit USDT chain ${network.ids.bybit}`,
    );
    if (!contractMatches(network, row, 'contractAddress', { tracked })) {
      throw hold(
        'CONTRACT_MISMATCH',
        `Bybit ${network.ids.bybit} USDT contract is not ${network.usdt} (${network.label})`,
      );
    }
    return row;
  }

  return {
    exchange: 'bybit',
    label: VENUE,

    async keyCheck() {
      const result = ok(await client.privateGetV5UserQueryApi(), 'key check');
      if (result.isMaster !== true) {
        throw hold(
          'KEY_NOT_MAIN_ACCOUNT',
          'Bybit gives deposit addresses only to main-account keys (isMaster is not true)',
        );
      }
    },

    async networkStatus(network) {
      const row = await chainRow(network);
      const minimum = minimumFrom(row, MIN_FIELD, { venue: VENUE, network, tracked });
      // Coin info (https://bybit-exchange.github.io/docs/v5/asset/coin-info): `chainDeposit` is the
      // string "0" (suspend) or "1" (normal). Only "0" means closed; any other value is unreadable
      // and holds, naming the network and the field. The wire type decides: the JSON number 1, which
      // ccxt hands over as "1" when it re-quotes a response, is not the documented string.
      const flagType = typeProblem(row, 'chainDeposit', 'string', { tracked });
      if (flagType || (row.chainDeposit !== '0' && row.chainDeposit !== '1')) {
        throw hold(
          'DEPOSIT_FLAG_UNREADABLE',
          `Bybit chainDeposit for USDT on ${network.label} is ${JSON.stringify(row.chainDeposit ?? null)}` +
            `${flagType ? ` (${flagType})` : ''}, not the string "0" or "1", so fundkit cannot tell whether ` +
            'deposits are open there; it holds',
        );
      }
      if (row.chainDeposit === '0') {
        return {
          enabled: false,
          reason: `Bybit has USDT deposits on ${network.label} suspended now`,
          minimum,
          dust: null,
        };
      }
      return { enabled: true, minimum, dust: null };
    },

    /** The USDT deposit address on `network`: ccxt's read and the raw read must agree. */
    async depositAddress(network) {
      const gated = await client.fetchDepositAddressesByNetwork(COIN, { network: network.ccxtCode });
      const keys = Object.keys(gated ?? {});
      if (keys.length !== 1 || keys[0] !== network.ccxtCode) {
        throw hold(
          'WRONG_CHAIN',
          `Bybit answered for ${keys.join(', ') || 'no network'}, not ${network.ccxtCode}`,
        );
      }
      const entry = gated[network.ccxtCode];
      if (entry.currency !== undefined && entry.currency !== COIN) {
        throw hold('WRONG_COIN', `Bybit answered for ${entry.currency}, not USDT`);
      }
      const info = entry.info ?? {};
      const result = ok(
        await client.privateGetV5AssetDepositQueryAddress({ coin: COIN, chainType: network.ids.bybit }),
        'deposit address',
      );
      if (result.coin !== COIN) {
        throw hold('WRONG_COIN', `Bybit address response is for ${result.coin}, not USDT`);
      }
      const row = only(
        rowsOf(result.chains, 'the Bybit deposit address chains'),
        `Bybit USDT deposit address on ${network.ids.bybit}`,
      );
      if (row.chain !== network.ids.bybit) {
        throw hold('WRONG_CHAIN', `Bybit raw address row is for ${row.chain}, not ${network.ids.bybit}`);
      }
      for (const field of ['chain', 'addressDeposit', 'tagDeposit']) {
        if (row[field] !== info[field]) {
          throw hold('READS_DISAGREE', `the two Bybit address reads disagree on ${field}`);
        }
      }
      if (
        row.contractAddress !== undefined &&
        row.contractAddress !== '' &&
        // "The contract address of the coin. Only display last 6 characters" (Get Master Deposit
        // Address): a suffix is all this row can give.
        !contractMatches(network, row, 'contractAddress', { tracked, suffix: true })
      ) {
        throw hold(
          'CONTRACT_MISMATCH',
          `the Bybit address row contract does not end the USDT ${network.label} contract`,
        );
      }
      noMemo(row.tagDeposit, { venue: VENUE, field: 'tagDeposit', network });
      return {
        address: checkRecipient(row.addressDeposit, network),
        memo: null,
        source:
          'Bybit privateGetV5AssetDepositQueryAddress, cross-checked with fetchDepositAddressesByNetwork',
        readAt: nowIso(),
      };
    },

    /**
     * The deposit record with this transaction hash, classified; null only when the search
     * completed without it. `since` (ms): the earliest time the deposit can have been made;
     * `until` (ms, default now): the time of the lookup. [since, until] is searched in successive
     * windows of under 30 days (lookupWindows): first the `txID` filter in every window, then, when
     * that finds nothing, every window is paged through and matched here (at most
     * RECORDS_MAX_PAGES pages per window). The search is incomplete (HISTORY_INCOMPLETE, never
     * null) when a row's `txID` is not a readable string, a page's `nextPageCursor` is not a
     * string, a full page without a match has no `nextPageCursor` (missing or null: neither a
     * cursor nor the documented end-of-history value ""), the page cap of a window is reached while
     * a cursor is left, or the request budget
     * (RECORDS_MAX_REQUESTS) runs out first.
     */
    async findDeposit(network, txHash, { since, until } = {}) {
      const windows = lookupWindows(since, RECORDS_MAX_DAYS, until);
      const budget = requestBudget(VENUE, RECORDS_MAX_REQUESTS);
      const page = async (window, params, next) => {
        budget.take(next);
        return ok(
          await client.privateGetV5AssetDepositQueryRecord({ coin: COIN, ...window, ...params }),
          'deposit records',
        );
      };
      const search = historySearch(txHash, 'txID', { tracked });
      // Every page must carry its rows (a list of records); a page without them is not an empty history.
      const match = (result) => search.look(rowsOf(result.rows, 'the Bybit deposit records page rows'));
      const of = (i) => `search interval ${i + 1} of ${windows.length}`;
      let row;
      for (let i = 0; !row && i < windows.length; i += 1) {
        row = match(await page(windows[i], { txID: txHash }, `the txID query of ${of(i)}`));
      }
      let capped = null;
      for (let i = 0; !row && i < windows.length; i += 1) {
        let cursor = '';
        let pages = 0;
        while (!row && pages < RECORDS_MAX_PAGES) {
          const result = await page(
            windows[i],
            { limit: RECORDS_PAGE, ...(cursor ? { cursor } : {}) },
            `page ${pages + 1} of ${of(i)}`,
          );
          pages += 1;
          row = match(result);
          const next = result.nextPageCursor;
          if (next !== undefined && next !== null && typeof next !== 'string') {
            throw historyIncomplete(VENUE, `nextPageCursor is ${JSON.stringify(next)}, not a string`);
          }
          // H3 (repair round 9): a full page may be followed by more. Without a cursor to go on and
          // without Bybit's documented end of history (an empty string), the rest is unread.
          if (!row && (next === undefined || next === null) && result.rows.length >= RECORDS_PAGE) {
            throw historyIncomplete(
              VENUE,
              `${of(i)}: a full page of ${result.rows.length} records came with nextPageCursor ` +
                `${next === undefined ? 'missing' : 'null'}, neither a cursor to the next page nor the end of the history ("")`,
            );
          }
          cursor = next ?? '';
          if (!cursor) break;
        }
        if (!row && cursor) capped ??= `${RECORDS_MAX_PAGES} pages of ${of(i)} were read and more remain`;
      }
      if (!row) {
        if (capped) throw historyIncomplete(VENUE, capped);
        const unreadable = search.unreadable();
        if (unreadable) throw historyIncomplete(VENUE, unreadable);
        return search.none();
      }
      // The codes decided on, by their documented wire types (deposit record docs): status and
      // travelRuleStatus integers (a JSON integer or, as Bybit V5 sends them live, a string of
      // digits: round 13), depositType a string; anything else fails the read.
      const what = 'the Bybit deposit record';
      requireType(row, 'status', 'integer', { tracked, what });
      requireType(row, 'depositType', 'string', { tracked, optional: true, what });
      requireType(row, 'travelRuleStatus', 'integer', { tracked, optional: true, what });
      const { status, text, raw } = bybitDepositStatus(row);
      return {
        status,
        ...creditedAmount(row, AMOUNT_FIELD, { venue: VENUE, tracked }),
        network: row.chain,
        exchangeStatus: { raw, text },
      };
    },
  };
}
