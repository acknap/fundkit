// Binance deposit-side reads for USDT on the configured EVM networks. The client is a ccxt
// `binance` instance (or a test fake with the same methods).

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
  thresholdFrom,
  typeProblem,
} from './common.mjs';
import { tracksWireTypes } from './wire.mjs';

const VENUE = 'Binance';
const MIN_FIELD = 'Binance networkList depositMin';
const DUST_FIELD = 'Binance networkList depositDust';
const AMOUNT_FIELD = 'Binance deposit history amount';
/**
 * Deposit history (https://developers.binance.com/docs/wallet/capital/deposite-history): filters
 * `txId`, `startTime`/`endTime` ("time between startTime and endTime must be less than 90 days";
 * default: the last 90 days), pages by `offset`/`limit` (limit max 1000).
 */
const HISTORY_MAX_DAYS = 90;
/**
 * The address space Binance names in the `coin` field of a deposit-address-list row, per network
 * id. The docs (https://developers.binance.com/docs/wallet/capital/fetch-deposit-address-list-with-network)
 * say: "coin here means network address space, ETH for all EVM-like network". A live read-only
 * call on 2026-12-01 answered `"coin":"ETH"` for both `{coin: USDT, network: BSC}` and
 * `{coin: USDT, network: ARBITRUM}`. Any other value holds.
 */
const ADDRESS_SPACE = Object.freeze({ BSC: 'ETH', ARBITRUM: 'ETH' });
const HISTORY_PAGE = 1000;
const HISTORY_MAX_PAGES = 20;
/**
 * The most requests one deposit-history search makes, over all its windows (G4): a `txId` query
 * and one page in each of 30 windows (over seven years of sparse history since the plan), or one
 * window's whole 20-page cap with room to spare. ccxt spaces the requests by its rate limit.
 */
const HISTORY_MAX_REQUESTS = 60;

/**
 * Deposit history `status` values, from the official docs:
 * https://developers.binance.com/docs/wallet/capital/deposite-history
 * "0: pending, 1: success, 2: rejected, 6: credited but cannot withdraw, 7: Wrong Deposit,
 *  8: Waiting User confirm". `travelRuleStatus` 1: "travel rule required to provide deposit info".
 * 7 (Wrong Deposit) and 8 (Waiting User confirm) need the account owner to act: held.
 */
const DEPOSIT_STATUS = Object.freeze({
  0: ['pending', 'pending'],
  1: ['credited', 'success'],
  2: ['failed', 'rejected'],
  6: ['credited', 'credited but cannot withdraw'],
  7: ['held', 'Wrong Deposit'],
  8: ['held', 'Waiting User confirm'],
});

export function binanceDepositStatus(row) {
  const raw = row.status;
  const known = DEPOSIT_STATUS[integerOf(raw)] ?? [
    'pending',
    `undocumented Binance status ${JSON.stringify(raw)}`,
  ];
  const [status, text] = known;
  // travelRuleStatus 1 needs the account owner to provide information: held whatever the status.
  if (integerOf(row.travelRuleStatus) === 1) {
    return { status: 'held', text: `${text}; travel rule required to provide deposit info`, raw };
  }
  return { status, text, raw };
}

export function createBinanceVenue(client) {
  const tracked = tracksWireTypes(client);
  async function networkRow(network) {
    const coins = rowsOf(await client.sapiGetCapitalConfigGetall(), 'the Binance coin list');
    const coin = only(
      coins.filter((entry) => entry.coin === COIN),
      'USDT entry in the Binance coin list',
    );
    const row = only(
      rowsOf(coin.networkList, 'the Binance USDT networkList').filter(
        (entry) => entry.network === network.ids.binance,
      ),
      `Binance USDT network ${network.ids.binance}`,
    );
    if (!contractMatches(network, row, 'contractAddress', { tracked })) {
      throw hold(
        'CONTRACT_MISMATCH',
        `Binance ${network.ids.binance} USDT contract is not ${network.usdt} (${network.label})`,
      );
    }
    // The memo flag of the network row (All Coins' Information,
    // https://developers.binance.com/docs/wallet/capital): `withdrawTag` "If the coin needs to provide
    // memo to withdraw"; `sameAddress` is "Obsoleted, recomment to use withdrawTag" and is not read.
    // Only a JSON boolean (on the wire) is readable; anything else holds. The address row's `tag` is
    // checked as well.
    if (typeof row.withdrawTag !== 'boolean' || typeProblem(row, 'withdrawTag', 'boolean', { tracked })) {
      throw hold(
        'MEMO_FLAG_UNREADABLE',
        `Binance withdrawTag for USDT on ${network.label} is not true or false ` +
          `(${JSON.stringify(row.withdrawTag ?? null)}), so fundkit cannot tell whether a memo is required`,
      );
    }
    if (row.withdrawTag) noMemo('required', { venue: VENUE, field: 'withdrawTag', network });
    return row;
  }

  return {
    exchange: 'binance',
    label: VENUE,

    async keyCheck() {
      const data = await client.sapiGetAccountApiRestrictions();
      if (data?.enableReading !== true) {
        throw hold('KEY_CANNOT_READ', 'the Binance API key check shows enableReading is not true');
      }
    },

    /**
     * {enabled, reason?, minimum, dust} for USDT deposits on `network`; holds on a bad row.
     * The legacy rule (fundkit-legacy lib/venues/index.mjs:189-207): Binance documents no meaning
     * for `depositDust`, so it is never the minimum; when the row publishes no `depositMin`, an
     * unreadable `depositDust` holds and a readable one is a threshold the amount must exceed.
     */
    async networkStatus(network) {
      const row = await networkRow(network);
      const minimum = minimumFrom(row, MIN_FIELD, { venue: VENUE, network, tracked });
      const dust = minimum.known
        ? null
        : thresholdFrom(row, 'depositDust', DUST_FIELD, {
            venue: VENUE,
            network,
            code: 'DEPOSIT_DUST_UNREADABLE',
            tracked,
          });
      // All Coins' Information (https://developers.binance.com/docs/wallet/capital): `depositEnable`
      // and `busy` are booleans. Only an explicit `false` deposit flag (or `busy: true`) means
      // closed; any other value (a JSON number or string included) is unreadable and holds, naming
      // the network and the field.
      for (const flag of ['depositEnable', 'busy']) {
        if (typeof row[flag] !== 'boolean' || typeProblem(row, flag, 'boolean', { tracked })) {
          throw hold(
            'DEPOSIT_FLAG_UNREADABLE',
            `Binance ${flag} for USDT on ${network.label} is ${JSON.stringify(row[flag] ?? null)}, not true ` +
              'or false, so fundkit cannot tell whether deposits are open there; it holds',
          );
        }
      }
      if (row.depositEnable === false) {
        return {
          enabled: false,
          reason: `Binance has USDT deposits on ${network.label} disabled now`,
          minimum,
          dust,
        };
      }
      if (row.busy === true) {
        return {
          enabled: false,
          reason: `Binance marks USDT deposits on ${network.label} busy now`,
          minimum,
          dust,
        };
      }
      return { enabled: true, minimum, dust };
    },

    /** The default USDT deposit address on `network`, read twice and cross-checked. */
    async depositAddress(network) {
      const gated = await client.fetchDepositAddress(COIN, { network: network.ccxtCode });
      if (gated?.network !== undefined && gated.network !== network.ccxtCode) {
        throw hold('WRONG_CHAIN', `Binance answered for network ${gated.network}, not ${network.ccxtCode}`);
      }
      if (gated?.currency !== undefined && gated.currency !== COIN) {
        throw hold('WRONG_COIN', `Binance answered for ${gated.currency}, not USDT`);
      }
      const list = await client.sapiGetCapitalDepositAddressList({
        coin: COIN,
        network: network.ids.binance,
      });
      // `isDefault` is a JSON integer (1 for the default address); ccxt may hand it over re-quoted,
      // and a string of digits reads too (round 13). Only the integer 1 (the number 1, or "1") marks
      // the default; "01" does not (follow-ups, decision 16).
      const current = only(
        rowsOf(list, 'the Binance address list').filter(
          (entry) =>
            !typeProblem(entry, 'isDefault', 'integer', { tracked }) &&
            (entry.isDefault === 1 || entry.isDefault === '1'),
        ),
        'default Binance deposit address (isDefault: 1)',
      );
      const space = ADDRESS_SPACE[network.ids.binance];
      if (space === undefined || current.coin !== space) {
        throw hold(
          'WRONG_COIN',
          `the Binance deposit address row names address space ${JSON.stringify(current.coin ?? null)}, ` +
            `not ${JSON.stringify(space ?? null)} (the documented EVM address space) for ${network.label}`,
        );
      }
      noMemo(current.tag, { venue: VENUE, field: 'tag', network });
      noMemo(gated?.info?.tag, { venue: VENUE, field: 'tag', network });
      const gatedAddress = gated?.info?.address ?? gated?.address;
      if (typeof current.address !== 'string' || current.address !== gatedAddress) {
        throw hold('READS_DISAGREE', 'the two Binance deposit address reads disagree');
      }
      return {
        address: checkRecipient(current.address, network),
        memo: null,
        source:
          'Binance sapiGetCapitalDepositAddressList (isDefault 1), cross-checked with fetchDepositAddress',
        readAt: nowIso(),
      };
    },

    /**
     * The deposit record with this transaction hash, classified; null only when the search
     * completed without it. `since` (ms): the earliest time the deposit can have been made (the
     * plan's creation, minus a margin); `until` (ms, default now): the time of the lookup.
     * [since, until] is searched in successive windows of under 90 days (lookupWindows): first the
     * `txId` filter in every window, then, when that finds nothing (the exchange may write the hash
     * differently), every window is paged through and matched here (at most HISTORY_MAX_PAGES pages
     * per window). The search is incomplete (HISTORY_INCOMPLETE, never null) when a row's `txId` is
     * not a readable string, the last page read at a window's page cap is full (more may remain), or
     * the request budget (HISTORY_MAX_REQUESTS) runs out first.
     */
    async findDeposit(network, txHash, { since, until } = {}) {
      const windows = lookupWindows(since, HISTORY_MAX_DAYS, until);
      const budget = requestBudget(VENUE, HISTORY_MAX_REQUESTS);
      const page = async (window, params, next) => {
        budget.take(next);
        // Every page is a top-level list of records; anything else is not an empty history.
        return rowsOf(
          await client.sapiGetCapitalDepositHisrec({ coin: COIN, ...window, ...params }),
          'the Binance deposit history page',
        );
      };
      const search = historySearch(txHash, 'txId', { tracked });
      const of = (i) => `search interval ${i + 1} of ${windows.length}`;
      let row;
      for (let i = 0; !row && i < windows.length; i += 1) {
        row = search.look(await page(windows[i], { txId: txHash }, `the txId query of ${of(i)}`));
      }
      let capped = null;
      for (let i = 0; !row && i < windows.length; i += 1) {
        let more = false;
        for (let offset = 0, n = 0; !row && n < HISTORY_MAX_PAGES; n += 1) {
          const rows = await page(windows[i], { offset, limit: HISTORY_PAGE }, `page ${n + 1} of ${of(i)}`);
          row = search.look(rows);
          more = rows.length >= HISTORY_PAGE;
          if (!more) break;
          offset += rows.length;
        }
        if (!row && more) {
          capped ??= `${HISTORY_MAX_PAGES} full pages of ${of(i)} were read and more may remain`;
        }
      }
      if (!row) {
        if (capped) throw historyIncomplete(VENUE, capped);
        const unreadable = search.unreadable();
        if (unreadable) throw historyIncomplete(VENUE, unreadable);
        return search.none();
      }
      // The codes decided on, by their documented wire types (deposit history docs): status and
      // travelRuleStatus integers (a JSON integer or a string of digits: round 13); anything else
      // fails the read.
      const what = 'the Binance deposit record';
      requireType(row, 'status', 'integer', { tracked, what });
      requireType(row, 'travelRuleStatus', 'integer', { tracked, optional: true, what });
      const { status, text, raw } = binanceDepositStatus(row);
      const found = {
        status,
        ...creditedAmount(row, AMOUNT_FIELD, { venue: VENUE, tracked }),
        network: row.network,
        exchangeStatus: { raw, text },
      };
      // Phase B, decision 7: the wallet the deposit credited, by `walletType` (Binance's wallet API: "0-spot
      // wallet, 1-funding wallet"); anything else is null (not guessed). Kept off the enumerable fields so the
      // deposit record as topup_status reports it is unchanged.
      const wallet = typeProblem(row, 'walletType', 'integer', { tracked })
        ? undefined
        : integerOf(row.walletType);
      Object.defineProperty(found, 'creditedTo', {
        value: wallet === 0 ? 'MAIN' : wallet === 1 ? 'FUNDING' : null,
        enumerable: false,
      });
      // Status 6 "credited but cannot withdraw": the money is on the exchange, but Binance has not unlocked it;
      // a universal transfer sent then was answered with the undocumented 331020 and moved nothing (owner's
      // funding run, 2026-12-13), so the automatic transfer waits for status 1. Off the enumerable fields.
      Object.defineProperty(found, 'locked', {
        value: status === 'credited' && integerOf(raw) === 6,
        enumerable: false,
      });
      return found;
    },
  };
}
