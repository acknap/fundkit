// WhiteBIT deposit-side reads for USDT on the configured EVM networks. The client is a ccxt
// `whitebit` instance; fundkit calls the raw endpoints and decides on each field itself.
//
// Sources (read 2026-12-01):
// https://docs.whitebit.com/api-reference/market-data/asset-status-list.md (GET /api/v4/public/assets)
// https://docs.whitebit.com/api-reference/account-wallet/get-cryptocurrency-deposit-address.md
//   (POST /api/v4/main-account/address)
// https://docs.whitebit.com/api-reference/account-wallet/get-deposit-withdraw-history.md
//   (POST /api/v4/main-account/history)

import { checkRecipient } from '../address.mjs';
import { hold } from '../errors.mjs';
import {
  addressMissing,
  COIN,
  creditedAmount,
  historyIncomplete,
  historySearch,
  integerOf,
  minimumFrom,
  noMemo,
  nowIso,
  probeKey,
  PROVISIONAL,
  requestBudget,
  requireType,
  rowsOf,
  sentType,
  statusFrom,
  typeProblem,
  unknownMinimum,
} from './common.mjs';
import { tracksWireTypes } from './wire.mjs';

const VENUE = 'WhiteBIT';
const MIN_FIELD = 'WhiteBIT assets limits.deposit[network].min';
const ADDRESS_MIN_FIELD = 'WhiteBIT address required.minAmount';
const AMOUNT_FIELD = 'WhiteBIT history amount';
/**
 * History: "Results are sorted newest first"; no date filter; `limit` 1..500 (default 50; "above
 * 100 return large payloads"); "pagination is capped at offset + limit ≤ 10000". The search pages
 * from the newest record until a page ends the history or a record predates the plan.
 */
const HISTORY_PAGE = 100;
const HISTORY_MAX_OFFSET = 10_000;
const HISTORY_MAX_REQUESTS = HISTORY_MAX_OFFSET / HISTORY_PAGE;

/**
 * Deposit status codes (history docs): "Successful - 3, 7; Canceled - 4, 9; Unconfirmed by user -
 * 5; On hold - 21; Uncredited - 22 (a deposit below the network minimum waits in this status ...);
 * Pending - 15; AML wait - 26", "status 29 (Credited, on hold): the funds are credited, and part may
 * stay held until the network fully confirms the deposit. Status 23 is also reported as Pending";
 * Travel Rule: "Awaiting verification - 27", "Confirmation in progress - 28".
 * The docs differ from spec slice 2 v1 on 5, and the docs are followed: 5 ("Unconfirmed by user",
 * waits for the owner) is held, not pending. 29 ("the funds are credited, and part may stay held")
 * is a provisional credit: pending until 3 or 7 (follow-ups, decision 1).
 */
const DEPOSIT_STATUS = Object.freeze({
  3: ['credited', '3: Successful'],
  7: ['credited', '7: Successful'],
  29: ['pending', '29: Credited, on hold until the network fully confirms the deposit', PROVISIONAL],
  15: ['pending', '15: Pending'],
  23: ['pending', '23: Pending'],
  5: ['held', '5: Unconfirmed by user'],
  21: ['held', '21: On hold'],
  22: ['held', '22: Uncredited (below the network minimum)'],
  26: ['held', '26: AML wait'],
  27: ['held', '27: Travel Rule, awaiting verification'],
  28: ['held', '28: Travel Rule, confirmation in progress'],
  4: ['failed', '4: Canceled'],
  9: ['failed', '9: Canceled'],
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function createWhitebitVenue(client) {
  const tracked = tracksWireTypes(client);

  async function usdtAsset() {
    const assets = await client.v4PublicGetAssets();
    if (!isObject(assets)) throw hold('BAD_RESPONSE', 'the WhiteBIT asset list is not an object');
    const asset = assets[COIN];
    if (!isObject(asset)) throw hold('NETWORK_NOT_LISTED', 'WhiteBIT lists no USDT asset');
    return asset;
  }

  return {
    exchange: 'whitebit',
    label: VENUE,

    /** One read the top-up needs (deposit history); WhiteBIT keys enable endpoints one by one. */
    async keyCheck() {
      await probeKey(
        VENUE,
        'access to /api/v4/main-account/address and /api/v4/main-account/history (and "Balance transfer" for transfers between accounts)',
        () =>
          client.v4PrivatePostMainAccountHistory({ transactionMethod: 1, ticker: COIN, limit: 1, offset: 0 }),
      );
    },

    /**
     * The USDT asset: `can_deposit` (boolean), `networks.deposits` ("Networks available for
     * depositing. Absent when deposits are disabled for the asset"), `memo.deposit` (boolean), and
     * the network's `limits.deposit[network].min` ("the minimum applied to a crypto deposit on that
     * network"). WhiteBIT publishes no token contract: the card says so.
     */
    async networkStatus(network) {
      const id = network.ids.whitebit;
      const asset = await usdtAsset();
      const flagProblem = typeProblem(asset, 'can_deposit', 'boolean', { tracked });
      if (flagProblem) {
        throw hold(
          'DEPOSIT_FLAG_UNREADABLE',
          `WhiteBIT can_deposit for USDT is ${JSON.stringify(asset.can_deposit ?? null)} (${flagProblem}), so ` +
            `fundkit cannot tell whether deposits on ${network.label} are open; it holds`,
        );
      }
      const base = { dust: null, contractUnconfirmed: true };
      if (asset.can_deposit === false) {
        return {
          enabled: false,
          reason: `WhiteBIT has USDT deposits disabled now`,
          minimum: unknownMinimum(MIN_FIELD),
          ...base,
        };
      }
      const networks = isObject(asset.networks) ? asset.networks : null;
      const deposits = rowsOrStrings(networks?.deposits, 'the WhiteBIT USDT networks.deposits');
      if (!deposits.includes(id)) {
        throw hold('NETWORK_NOT_LISTED', `WhiteBIT lists no USDT deposits on ${id}`);
      }
      if (isObject(asset.memo)) {
        requireType(asset.memo, 'deposit', 'boolean', {
          tracked,
          optional: true,
          what: 'WhiteBIT USDT memo',
        });
        if (asset.memo.deposit === true) noMemo('required', { venue: VENUE, field: 'memo.deposit', network });
      }
      const limit =
        isObject(asset.limits) && isObject(asset.limits.deposit) ? asset.limits.deposit[id] : undefined;
      const minimum = isObject(limit)
        ? minimumFrom(limit, MIN_FIELD, { venue: VENUE, network, tracked, key: 'min' })
        : unknownMinimum(MIN_FIELD);
      return { enabled: true, minimum, ...base };
    },

    /**
     * POST /api/v4/main-account/address {ticker, network}: "The endpoint creates the address when
     * none exists, and repeated calls return the same address" (allowed: the owner's own address).
     */
    async depositAddress(network) {
      const id = network.ids.whitebit;
      const answer = await client.v4PrivatePostMainAccountAddress({ ticker: COIN, network: id });
      const account = isObject(answer) ? answer.account : undefined;
      if (!isObject(account)) {
        throw hold('BAD_RESPONSE', 'the WhiteBIT deposit address answer has no account');
      }
      if (account.address === undefined || account.address === null || account.address === '') {
        throw addressMissing(VENUE, network);
      }
      requireType(account, 'address', 'string', { tracked, what: 'the WhiteBIT deposit address' });
      noMemo(account.memo, { venue: VENUE, field: 'memo', network });
      const address = checkRecipient(account.address, network);
      // required.minAmount (string): "Minimum deposit amount. A crypto deposit below the network
      // minimum is not rejected. The deposit is recorded with status 22 (uncredited) ..." (repair
      // round 1, item 2). topup_prepare applies the higher of it and limits.deposit[network].min.
      const minimum = isObject(answer.required)
        ? minimumFrom(answer.required, ADDRESS_MIN_FIELD, {
            venue: VENUE,
            network,
            tracked,
            key: 'minAmount',
          })
        : unknownMinimum(ADDRESS_MIN_FIELD);
      return {
        address,
        memo: null,
        minimum,
        source: `WhiteBIT POST /api/v4/main-account/address (ticker USDT, network ${id})`,
        readAt: nowIso(),
      };
    },

    /**
     * The deposit record with this hash; null only after a complete search: pages of 100, newest
     * first, until a page ends the history (fewer than 100 records) or a record was created before
     * `since`. Incomplete (HISTORY_INCOMPLETE): a record whose `transactionHash` is not a string,
     * or the offset cap (10000) reached first.
     */
    async findDeposit(network, txHash, { since } = {}) {
      const budget = requestBudget(VENUE, HISTORY_MAX_REQUESTS);
      const search = historySearch(txHash, 'transactionHash', { tracked });
      const sinceSeconds = Number.isFinite(since) ? Math.floor(since / 1000) : null;
      let row;
      let complete = false;
      for (let offset = 0; !row && offset + HISTORY_PAGE <= HISTORY_MAX_OFFSET; offset += HISTORY_PAGE) {
        budget.take(`the page at offset ${offset}`);
        const answer = await client.v4PrivatePostMainAccountHistory({
          transactionMethod: 1,
          ticker: COIN,
          limit: HISTORY_PAGE,
          offset,
        });
        const records = rowsOf(isObject(answer) ? answer.records : undefined, 'the WhiteBIT history records');
        row = search.look(records);
        if (records.length < HISTORY_PAGE) {
          complete = true;
          break;
        }
        const last = records.at(-1);
        const created = typeProblem(last, 'createdAt', 'integer', { tracked })
          ? undefined
          : integerOf(last.createdAt);
        if (sinceSeconds !== null && created !== undefined && created < sinceSeconds) {
          complete = true;
          break;
        }
      }
      if (!row) {
        if (!complete) {
          throw historyIncomplete(VENUE, `the offset cap of ${HISTORY_MAX_OFFSET} records was reached first`);
        }
        const unreadable = search.unreadable();
        if (unreadable) throw historyIncomplete(VENUE, unreadable);
        return search.none();
      }
      const what = 'the WhiteBIT deposit record';
      requireType(row, 'status', 'integer', { tracked, what });
      requireType(row, 'ticker', 'string', { tracked, what });
      if (row.ticker !== COIN) {
        throw hold('BAD_RESPONSE', `${what} is for ${JSON.stringify(row.ticker)}, not USDT`);
      }
      // network: "string, nullable" (history docs; repair round 1, item 4). Omitted or null, the
      // record is identified by its hash and ticker on the plan's chain; present, it must be the
      // plan's network id.
      if (!historyNetworkAbsent(row, tracked)) {
        requireType(row, 'network', 'string', { tracked, what });
        if (row.network !== network.ids.whitebit) {
          throw hold(
            'BAD_RESPONSE',
            `${what} is on network ${JSON.stringify(row.network)}, not ${network.ids.whitebit}`,
          );
        }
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
        network: row.network ?? null,
        exchangeStatus: { raw, text },
        ...(provisional ? { provisional } : {}),
      };
    },
  };
}

/** Whether a history record's `network` is omitted or JSON null on the wire (both allowed). */
function historyNetworkAbsent(row, tracked) {
  const sent = sentType(row, 'network', tracked);
  return sent === 'absent' || sent === 'null';
}

/** A list of strings (WhiteBIT network ids), or a BAD_RESPONSE hold naming `what`. */
function rowsOrStrings(value, what) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw hold(
      'BAD_RESPONSE',
      `${what} is ${value === undefined ? 'missing' : 'not a list of network names'}; fundkit does not read it as empty`,
    );
  }
  return value;
}
