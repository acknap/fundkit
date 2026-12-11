// Gate deposit-side reads for USDT on the configured EVM networks (Gate API v4). The client is a
// ccxt `gate` instance; fundkit calls the raw endpoints and decides on each field itself.
//
// Sources (read 2026-12-01): https://www.gate.com/docs/developers/apiv4/en/ (wallet section and
// changelog) and the generated SDK docs that carry the same models,
// https://github.com/gateio/gateapi-go/blob/master/docs/ (CurrencyChain.md, DepositAddress.md,
// MultiChainAddressItem.md, DepositRecord.md, WalletApi.md#ListDeposits).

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
  requestBudget,
  requireType,
  rowsOf,
  statusFrom,
  typeProblem,
  unknownMinimum,
} from './common.mjs';
import { tracksWireTypes } from './wire.mjs';

const VENUE = 'Gate';
const AMOUNT_FIELD = 'Gate deposit record amount';
/**
 * Gate publishes no per-chain USDT deposit minimum on /wallet/currency_chains. The deposit-address
 * answer carries `min_deposit_amount` (repair round 1, item 1), but for the whole answer, not per
 * chain: it is used only when it is unambiguous for the chain (exactly one multichain_addresses row,
 * for the chosen chain, whose address is the top-level `address`). Otherwise the minimum is shown
 * as unknown (slice 2, decision 6).
 */
const MIN_FIELD = 'Gate publishes no per-chain deposit minimum';
const ADDRESS_MIN_FIELD = 'Gate deposit_address min_deposit_amount';

/**
 * Whether `value` is a valid EVM address (checked as `checkRecipient` checks a recipient) equal to
 * the already-checked `address`; anything else (not a string, "multichain", a bad checksum) is not.
 */
function sameRecipient(value, address, network) {
  try {
    return checkRecipient(value, network) === address;
  } catch {
    return false;
  }
}
/**
 * GET /wallet/deposits: "Record query time range cannot exceed 30 days"; `from`/`to` in seconds
 * (default: the last 7 days); `limit` "limited to 500 transactions" (default 100); `offset` from 0.
 * There is no transaction-hash filter, so each window is paged through and matched here.
 */
const RECORDS_MAX_DAYS = 30;
const RECORDS_PAGE = 500;
const RECORDS_MAX_PAGES = 20;
/** At most this many requests per search: one page in each of 60 windows, or a full window cap. */
const RECORDS_MAX_REQUESTS = 120;

/**
 * DepositRecord `status` (gateapi-go docs/DepositRecord.md, and the v4 changelog, which added
 * BLOCKED, DEP_CREDITED and MANUAL): "REVIEW: Recharge review (compliance review) - PEND:
 * Processing - DONE: Waiting for funds to be unlocked - INVALID: Invalid data - TRACK: Track the
 * number of confirmations, waiting to add funds to the user (spot) - BLOCKED: Rejected Recharge -
 * DEP_CREDITED: Recharge to account, withdrawal is not unlocked". DONE and DEP_CREDITED are credited
 * (withdrawal lock does not matter, as with Binance 6); MANUAL (manual review) is held.
 */
const DEPOSIT_STATUS = Object.freeze({
  DONE: ['credited', 'DONE'],
  DEP_CREDITED: ['credited', 'DEP_CREDITED: credited, withdrawal not unlocked yet'],
  PEND: ['pending', 'PEND: processing'],
  TRACK: ['pending', 'TRACK: waiting for confirmations'],
  REVIEW: ['held', 'REVIEW: compliance review'],
  BLOCKED: ['held', 'BLOCKED: rejected recharge'],
  MANUAL: ['held', 'MANUAL: manual review'],
  INVALID: ['failed', 'INVALID: invalid data'],
});

export function gateDepositStatus(row) {
  const known = statusFrom(DEPOSIT_STATUS, row.status, row.status, VENUE);
  // v4.106.95 changelog: `refund_status` is "blocked deposit refund status, returned only when the
  // deposit record has a blocked deposit refund record" (REFUNDING, REFUNDED, REFUND_FAILED,
  // REJECTED): the deposit is blocked whatever its status says.
  if (row.refund_status !== undefined && row.refund_status !== null && row.refund_status !== '') {
    return {
      status: 'held',
      text: `${known.text}; refund_status ${JSON.stringify(row.refund_status)} (blocked deposit refund)`,
      raw: row.status,
    };
  }
  return known;
}

export function createGateVenue(client) {
  const tracked = tracksWireTypes(client);

  /** CurrencyChain row of USDT on `network`, with its contract checked. */
  async function chainRow(network) {
    const id = network.ids.gate;
    const rows = rowsOf(
      await client.publicWalletGetCurrencyChains({ currency: COIN }),
      'the Gate USDT currency chains',
    );
    const row = only(
      rows.filter((entry) => entry.chain === id),
      `Gate USDT chain ${id}`,
    );
    return row;
  }

  /**
   * A Gate integer flag (0 or 1, a JSON integer or a string of digits), or a hold naming it and
   * what fundkit cannot tell (`unknown`: by default whether deposits are open).
   */
  function flag(row, key, network, { optional = false, unknown = 'whether deposits are open there' } = {}) {
    const problem = typeProblem(row, key, 'integer', { tracked, optional });
    if (row[key] === undefined && optional && !problem) return 0;
    const value = problem ? undefined : integerOf(row[key]);
    if (value !== 0 && value !== 1) {
      throw hold(
        'DEPOSIT_FLAG_UNREADABLE',
        `Gate ${key} for USDT on ${network.label} is ${JSON.stringify(row[key] ?? null)}` +
          `${problem ? ` (${problem})` : ''}, not 0 or 1, so fundkit cannot tell ${unknown}; it holds`,
      );
    }
    return value;
  }

  return {
    exchange: 'gate',
    label: VENUE,

    /** One read the top-up needs (deposit records); Gate's key permission for it is Wallet (read). */
    async keyCheck() {
      await probeKey(
        VENUE,
        'the "Wallet" read permission ("Wallet" read-write for transfers between accounts)',
        () => client.privateWalletGetDeposits({ currency: COIN, limit: 1 }),
      );
    },

    async networkStatus(network) {
      const row = await chainRow(network);
      // contract_address: "Smart contract address for the currency; if no address is available, it
      // will be an empty string". An empty one confirms nothing (card line); any other must match.
      requireType(row, 'contract_address', 'string', {
        tracked,
        optional: true,
        what: 'the Gate USDT chain',
      });
      const published = typeof row.contract_address === 'string' && row.contract_address !== '';
      if (published && !contractMatches(network, row, 'contract_address', { tracked })) {
        throw hold(
          'CONTRACT_MISMATCH',
          `Gate ${network.ids.gate} USDT contract is not ${network.usdt} (${network.label})`,
        );
      }
      // is_disabled / is_deposit_disabled: "0 means NOT being disabled" (integers).
      const disabled = flag(row, 'is_disabled', network, { optional: true });
      const depositDisabled = flag(row, 'is_deposit_disabled', network);
      const minimum = unknownMinimum(MIN_FIELD);
      const extra = published ? {} : { contractUnconfirmed: true };
      if (disabled === 1 || depositDisabled === 1) {
        return {
          enabled: false,
          reason: `Gate has USDT deposits on ${network.label} disabled now`,
          minimum,
          dust: null,
          ...extra,
        };
      }
      // is_tag (integer, 0 or 1; repair round 1, item 3): 1 means a deposit on this chain needs a
      // tag, whether or not the address row carries a payment_id. fundkit never sends one: it holds.
      const tagUnknown = 'whether a tag is required for a deposit there';
      if (flag(row, 'is_tag', network, { optional: true, unknown: tagUnknown }) === 1) {
        noMemo('required', { venue: VENUE, field: 'is_tag', network });
      }
      return { enabled: true, minimum, dust: null, ...extra };
    },

    /**
     * GET /wallet/deposit_address?currency=USDT: the `multichain_addresses` row of the network
     * (exactly one). Gate may create the address on this read (allowed: the owner's own address).
     */
    async depositAddress(network) {
      const id = network.ids.gate;
      const answer = await client.privateWalletGetDepositAddress({ currency: COIN });
      if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
        throw hold('BAD_RESPONSE', 'the Gate deposit address answer is not an object');
      }
      if (answer.currency !== COIN) {
        throw hold(
          'WRONG_COIN',
          `the Gate deposit address answer is for ${JSON.stringify(answer.currency ?? null)}, not USDT`,
        );
      }
      const all = rowsOf(answer.multichain_addresses, 'the Gate multichain_addresses');
      const rows = all.filter((row) => row.chain === id);
      if (rows.length === 0) throw addressMissing(VENUE, network);
      const row = only(rows, `Gate USDT deposit address on ${id}`);
      // obtain_failed: "0: address successfully obtained - 1: failed to obtain address".
      requireType(row, 'obtain_failed', 'integer', { tracked, optional: true, what: 'the Gate address row' });
      if (integerOf(row.obtain_failed) === 1 || row.address === '' || row.address === undefined) {
        throw addressMissing(VENUE, network);
      }
      noMemo(row.payment_id, { venue: VENUE, field: 'payment_id', network });
      const address = checkRecipient(row.address, network);
      // Repair round 2, item 1: the top-level address is compared as a validated EVM address value
      // (checkRecipient, as for the row), so lowercase and EIP-55 spellings of one address match.
      const unambiguous = all.length === 1 && sameRecipient(answer.address, address, network);
      const minimum = unambiguous
        ? minimumFrom(answer, ADDRESS_MIN_FIELD, {
            venue: VENUE,
            network,
            tracked,
            key: 'min_deposit_amount',
            blankUnknown: true,
          })
        : unknownMinimum(MIN_FIELD);
      return {
        address,
        memo: null,
        minimum,
        source: `Gate GET /wallet/deposit_address (multichain_addresses chain ${id})`,
        readAt: nowIso(),
      };
    },

    /**
     * The deposit record with this hash; null only after a complete search of [since, until] in
     * windows of under 30 days, each paged through (offset) and matched here. Incomplete
     * (HISTORY_INCOMPLETE): a row whose `txid` is not a string, a window's page cap reached on a
     * full page, or the request budget used up.
     */
    async findDeposit(network, txHash, { since, until } = {}) {
      const windows = lookupWindows(since, RECORDS_MAX_DAYS, until);
      const budget = requestBudget(VENUE, RECORDS_MAX_REQUESTS);
      const search = historySearch(txHash, 'txid', { tracked });
      const of = (i) => `search interval ${i + 1} of ${windows.length}`;
      let row;
      let capped = null;
      for (let i = 0; !row && i < windows.length; i += 1) {
        const { startTime, endTime } = windows[i];
        const range =
          startTime === undefined
            ? {}
            : { from: Math.floor(startTime / 1000), to: Math.ceil(endTime / 1000) };
        let full = false;
        for (let n = 0, offset = 0; !row && n < RECORDS_MAX_PAGES; n += 1) {
          budget.take(`page ${n + 1} of ${of(i)}`);
          const rows = rowsOf(
            await client.privateWalletGetDeposits({ currency: COIN, ...range, limit: RECORDS_PAGE, offset }),
            'the Gate deposit records page',
          );
          row = search.look(rows);
          full = rows.length >= RECORDS_PAGE;
          if (!full) break;
          offset += rows.length;
        }
        if (!row && full) {
          capped ??= `${RECORDS_MAX_PAGES} full pages of ${of(i)} were read and more may remain`;
        }
      }
      if (!row) {
        if (capped) throw historyIncomplete(VENUE, capped);
        const unreadable = search.unreadable();
        if (unreadable) throw historyIncomplete(VENUE, unreadable);
        return search.none();
      }
      const what = 'the Gate deposit record';
      requireType(row, 'status', 'string', { tracked, what });
      requireType(row, 'chain', 'string', { tracked, what });
      requireType(row, 'currency', 'string', { tracked, what });
      if (row.currency !== COIN) {
        throw hold('BAD_RESPONSE', `${what} is for ${JSON.stringify(row.currency)}, not USDT`);
      }
      const { status, text, raw } = gateDepositStatus(row);
      return {
        status,
        ...creditedAmount(row, AMOUNT_FIELD, { venue: VENUE, tracked }),
        network: row.chain,
        exchangeStatus: { raw, text },
      };
    },
  };
}
