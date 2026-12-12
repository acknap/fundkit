// OKX deposit-side reads for USDT on the configured EVM networks (API v5, funding account). The
// client is a ccxt `okx` instance; fundkit calls the raw endpoints and decides on each field.
//
// Source (read 2026-12-01): https://www.okx.com/docs-v5/en/ (Funding Account: "Get currencies"
// GET /api/v5/asset/currencies, "Get deposit address" GET /api/v5/asset/deposit-address, "Get
// deposit history" GET /api/v5/asset/deposit-history). The API key needs the "Read" permission.
//
// OKX lists no USDT on BNB Smart Chain, so BSC is "not listed" without a request and the network
// choice falls through to Arbitrum One (chain "USDT-Arbitrum One").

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

const VENUE = 'OKX';
const MIN_FIELD = 'OKX currencies minDep';
const AMOUNT_FIELD = 'OKX deposit history amt';
/**
 * Deposit history: filters `ccy`, `txId`, `after` ("records earlier than the requested ts"),
 * `limit` ("The maximum is 100"), "in reverse chronological order". fundkit first asks for the
 * hash (`txId`), then pages back from the lookup time until a page reaches the plan's creation.
 */
const HISTORY_PAGE = 100;
const HISTORY_MAX_PAGES = 20;

/**
 * Deposit `state` (a String of digits): "0: waiting for confirmation, 1: deposit credited, 2:
 * deposit successful, 8: pending due to temporary deposit suspension on this crypto currency, 11:
 * match the address blacklist, 12: account or deposit is frozen, 13: sub-account deposit
 * interception, 14: KYC limit, 17: Pending response from Travel Rule vendor". "Deposit credited is
 * that there is sufficient number of blockchain confirmations for the currency to be credited to the
 * account, but it cannot be withdrawn yet": credited, as with Binance 6.
 */
const DEPOSIT_STATE = Object.freeze({
  0: ['pending', '0: waiting for confirmation'],
  1: ['credited', '1: deposit credited (not withdrawable yet)'],
  2: ['credited', '2: deposit successful'],
  8: ['held', '8: pending due to temporary deposit suspension'],
  11: ['held', '11: match the address blacklist'],
  12: ['held', '12: account or deposit is frozen'],
  13: ['held', '13: sub-account deposit interception'],
  14: ['held', '14: KYC limit'],
  17: ['held', '17: pending response from Travel Rule vendor'],
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function createOkxVenue(client) {
  const tracked = tracksWireTypes(client);

  /** The `data` list of an OKX answer with code "0", or a BAD_RESPONSE hold. */
  function dataOf(response, what) {
    if (!isObject(response) || response.code !== '0') {
      throw hold(
        'BAD_RESPONSE',
        `OKX ${what} answered code ${JSON.stringify(response?.code ?? null)}, not "0"`,
      );
    }
    return rowsOf(response.data, `the OKX ${what} data`);
  }

  function chainOf(network) {
    const id = network.ids.okx;
    if (!id) throw hold('NETWORK_NOT_LISTED', `OKX lists no USDT deposits on ${network.label}`);
    return id;
  }

  /** `row[key]`, an OKX contract (full address or its last 6 digits), matches; '' confirms nothing. */
  function contractOk(network, row, key) {
    requireType(row, key, 'string', { tracked, optional: true, what: `the OKX USDT ${key}` });
    const published = typeof row[key] === 'string' && row[key] !== '';
    if (published && !contractMatches(network, row, key, { tracked, suffix: true })) {
      throw hold(
        'CONTRACT_MISMATCH',
        `OKX ${network.ids.okx} USDT ${key} does not name ${network.usdt} (${network.label})`,
      );
    }
    return published;
  }

  return {
    exchange: 'okx',
    label: VENUE,

    async keyCheck() {
      await probeKey(
        VENUE,
        'the "Read" permission (and "Trade" for transfers between accounts, "Withdraw" for withdrawals)',
        () => client.privateGetAssetDepositHistory({ ccy: COIN, limit: 1 }),
        { passphrase: true },
      );
    },

    async networkStatus(network) {
      const id = chainOf(network);
      const row = only(
        dataOf(await client.privateGetAssetCurrencies({ ccy: COIN }), 'currencies').filter(
          (entry) => entry.ccy === COIN && entry.chain === id,
        ),
        `OKX USDT chain ${id}`,
      );
      const published = contractOk(network, row, 'ctAddr');
      const flagProblem = typeProblem(row, 'canDep', 'boolean', { tracked });
      if (flagProblem) {
        throw hold(
          'DEPOSIT_FLAG_UNREADABLE',
          `OKX canDep for USDT on ${network.label} is ${JSON.stringify(row.canDep ?? null)} (${flagProblem}), ` +
            'not true or false, so fundkit cannot tell whether deposits are open there; it holds',
        );
      }
      const minimum = minimumFrom(row, MIN_FIELD, {
        venue: VENUE,
        network,
        tracked,
        key: 'minDep',
        blankUnknown: true,
      });
      const extra = published ? {} : { contractUnconfirmed: true };
      if (row.canDep === false) {
        return {
          enabled: false,
          reason: `OKX has USDT deposits on ${network.label} disabled now`,
          minimum,
          dust: null,
          ...extra,
        };
      }
      return { enabled: true, minimum, dust: null, ...extra };
    },

    /**
     * GET /api/v5/asset/deposit-address?ccy=USDT returns the deposit addresses "including
     * previously-used addresses"; `selected` is "true if the current deposit address is selected by
     * the website page". The one selected row of the chain is used.
     */
    async depositAddress(network) {
      const id = chainOf(network);
      const rows = dataOf(
        await client.privateGetAssetDepositAddress({ ccy: COIN }),
        'deposit address',
      ).filter((row) => row.chain === id && row.ccy === COIN);
      if (rows.length === 0) throw addressMissing(VENUE, network);
      const selected = rows.filter(
        (row) => !typeProblem(row, 'selected', 'boolean', { tracked }) && row.selected === true,
      );
      if (selected.length !== 1) {
        throw hold(
          'AMBIGUOUS_ROWS',
          `OKX lists ${rows.length} USDT deposit addresses on ${id}, ${selected.length} of them marked selected; exactly one is required`,
        );
      }
      const [row] = selected;
      contractOk(network, row, 'ctAddr');
      for (const field of ['tag', 'memo', 'pmtId']) noMemo(row[field], { venue: VENUE, field, network });
      if (row.addrEx !== undefined && row.addrEx !== null) {
        noMemo('addrEx', { venue: VENUE, field: 'addrEx', network });
      }
      requireType(row, 'addr', 'string', { tracked, what: 'the OKX deposit address row' });
      // `to`: "The beneficiary account 6: Funding account 18: Trading account" (Phase B, decision 7).
      const creditsTo = typeProblem(row, 'to', 'string', { tracked }) ? null : row.to;
      const found = {
        address: checkRecipient(row.addr, network),

        memo: null,
        source: `OKX GET /api/v5/asset/deposit-address (chain ${id}, selected)`,
        readAt: nowIso(),
      };
      // Off the enumerable fields: the address as the plan records it is unchanged.
      Object.defineProperty(found, 'creditsTo', { value: creditsTo, enumerable: false });
      return found;
    },

    /**
     * The deposit with this hash; null only after a complete search: the `txId` query, then pages
     * back from `until` (each `after` the oldest `ts` of the previous page, plus one millisecond so
     * that no record of that millisecond is skipped) until a page is not full or reaches `since`.
     * Incomplete (HISTORY_INCOMPLETE): a `txId` that is not a string, a full page without a readable
     * or an older oldest `ts`, or the page cap.
     */
    async findDeposit(network, txHash, { since, until = Date.now() } = {}) {
      const budget = requestBudget(VENUE, HISTORY_MAX_PAGES + 1);
      const search = historySearch(txHash, 'txId', { tracked });
      const page = async (params, next) => {
        budget.take(next);
        return dataOf(
          await client.privateGetAssetDepositHistory({ ccy: COIN, ...params }),
          'deposit history',
        );
      };
      let row = search.look(await page({ txId: txHash }, 'the txId query'));
      let incomplete = null;
      let after = Math.floor(until) + 1;
      for (let n = 1; !row; n += 1) {
        if (n > HISTORY_MAX_PAGES) {
          incomplete = `${HISTORY_MAX_PAGES} pages were read and older records remain`;
          break;
        }
        const rows = await page({ after: String(after), limit: String(HISTORY_PAGE) }, `page ${n}`);
        row = search.look(rows);
        if (row || rows.length < HISTORY_PAGE) break;
        const stamps = rows.map((entry) =>
          typeProblem(entry, 'ts', 'integer', { tracked }) ? undefined : integerOf(entry.ts),
        );
        if (stamps.some((ts) => ts === undefined)) {
          incomplete = `page ${n} has a record whose ts is not a timestamp, so fundkit cannot page further`;
          break;
        }
        const oldest = Math.min(...stamps);
        if (Number.isFinite(since) && oldest < since) break;
        if (oldest + 1 >= after) {
          incomplete = `page ${n} holds ${rows.length} records of one millisecond, so fundkit cannot page past it`;
          break;
        }
        after = oldest + 1;
      }
      if (!row) {
        if (incomplete) throw historyIncomplete(VENUE, incomplete);
        const unreadable = search.unreadable();
        if (unreadable) throw historyIncomplete(VENUE, unreadable);
        return search.none();
      }
      const what = 'the OKX deposit record';
      requireType(row, 'state', 'integer', { tracked, what });
      requireType(row, 'ccy', 'string', { tracked, what });
      requireType(row, 'chain', 'string', { tracked, what });
      if (row.ccy !== COIN) throw hold('BAD_RESPONSE', `${what} is for ${JSON.stringify(row.ccy)}, not USDT`);
      const { status, text, raw } = statusFrom(DEPOSIT_STATE, integerOf(row.state), row.state, VENUE);
      return {
        status,
        ...creditedAmount(row, AMOUNT_FIELD, { venue: VENUE, tracked, key: 'amt' }),
        network: row.chain,
        exchangeStatus: { raw, text },
      };
    },
  };
}
