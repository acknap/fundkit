// Bybit withdrawals of USDT from the Funding account (`FUND`) to the hot wallet, on chain (`forceChain=1`), with
// the fee on top (`feeType=0`: the amount is what arrives) (spec Phase C, decision 5). Mode detection is Phase B's
// (unified trading accounts only; anything else is ACCOUNT_MODE_UNKNOWN).
//
// Sources (read 2026-12-11/12):
// - https://bybit-exchange.github.io/docs/v5/asset/withdraw: POST /v5/asset/withdraw/create {coin, chain, address
//   ("must be saved in the address book"), amount (string), timestamp, forceChain (1 "forces an on-chain
//   withdrawal"), accountType (FUND), feeType (0: "the amount you enter is what you receive"), requestId (1 to 32
//   letters and digits, "used for idempotent verification")}; answer {id}. "Only the master UID's API key", one
//   withdrawal per 10 s per chain and coin, "Make sure you have whitelisted your wallet address."
// - https://bybit-exchange.github.io/docs/v5/asset/coin-info: GET /v5/asset/coin/query-info chains[] {chain,
//   chainWithdraw ("0": suspend, "1": normal), withdrawFee ("If withdraw fee is empty, It means that this coin does
//   not support withdrawal"), withdrawMin, minAccuracy ("The precision of withdraw or deposit"),
//   withdrawPercentageFee ("0.022 means 2.2%"), contractAddress}; all strings.
// - https://bybit-exchange.github.io/docs/v5/asset/withdraw/withdraw-record: GET /v5/asset/withdraw/query-record
//   {withdrawID, coin, withdrawType (0 on chain), startTime, endTime ("less than 30 days"), limit (1-50), cursor};
//   rows {withdrawId, txID, chain, amount, withdrawFee, status, toAddress, createTime (ms, string)}. A row carries no
//   requestId, so a withdrawal whose answer was lost is matched by address, chain, amount and time. The page's
//   example answer carries a non-empty nextPageCursor although it is complete; the owner's live check (build
//   283d137, 2026-12-12) saw one withdrawal listed 10 times when the cursor was followed. So a read by withdrawID is
//   one request, the history read stops on an empty or repeated cursor or a page with no new row, and rows with
//   one withdrawId count once (two that differ in a field fundkit decides on are unknown).
// - https://bybit-exchange.github.io/docs/v5/enum#withdrawstatus: SecurityCheck, Pending, success, CancelByUser,
//   Reject, Fail, BlockchainConfirmed, MoreInformationRequired, Unknown ("a rare status").
// - https://bybit-exchange.github.io/docs/v5/error (source: docs/v5/error.mdx in
//   https://github.com/bybit-exchange/docs at 93e148eef9d57f8a1e03cea593e5acc47acba588, read 2026-12-12), sections
//   "UTA" and "Asset". The Withdraw page lists no error codes, and no page says that a non-zero retCode means no
//   withdrawal was created, so the send's answer is classified by each code's documented text (CODES): a code whose
//   text says the withdrawal or the request was rejected is `refused` (nothing was withdrawn), with the cause it
//   names; every other code, and any code with an HTTP status of 500 or above, is `unknown`. Kept `unknown` because
//   their texts do not exclude a created withdrawal: 131001 "openapi svc error", 131003 "Internal error", 131082 "Do
//   not repeat the request", 131099 "Hot wallet status can cancel the withdraw", 10000 "Server Timeout", 10014
//   "Invalid duplicate request.", 10016 "Server error."; and 10018 "Exceeded the IP Rate Limit.", struck through on
//   the page (no longer documented). 131002 is listed twice, "Parameter error" and "Withdraw address chain or
//   destination tag are not equal", so a refusal also quotes Bybit's own retMsg (when it is a non-empty string) in
//   exchangeText, which passes the session's redaction. Owner's live check 2026-12-12 (UTA 2.0, FUND, BSC): 131002
//   at the send, and no withdrawal was created.

import { compareDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import { COIN, contractMatches, only, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import { CLOCK_SLACK_MS, errorBody } from '../transfers/common.mjs';
import {
  configDecimal,
  configUnreadable,
  errorCode,
  failedSend,
  fixedFee,
  precisionDigits,
  sameAddress,
  soleRow,
  statusOutcome,
  txHashOf,
} from './common.mjs';

const LABEL = 'Bybit';
const ADDRESS_ACTION =
  'Save the hot wallet in the Bybit withdrawal address book for this chain (and wait out the new-address lock if it is on), then prepare again';
const CODES = Object.freeze({
  10005: {
    cause: 'permission',
    text: 'Permission denied, please check your API key permissions.',
    permission: 'Wallet: Withdraw',
  },
  10010: {
    cause: 'permission',
    text: "Unmatched IP, please check your API key's bound IP addresses.",
    permission: "this server's IP on the key's IP whitelist",
  },
  131085: { cause: 'balance', text: 'Withdrawal amount is greater than your available balance' },
  131097: { cause: 'disabled', text: 'Withdrawal of this currency has been closed' },
  131093: {
    cause: 'address',
    text: 'The withdrawal address is not in the whitelist',
    action: ADDRESS_ACTION,
  },
  131083: { cause: 'address', text: 'Withdraw only allowed from address book', action: ADDRESS_ACTION },
  131098: {
    cause: 'address',
    text: 'Withdrawal currently is not available from new address',
    action: 'Wait until the Bybit new-address lock for the hot wallet ends, then prepare again',
  },
  131095: { cause: 'limit', text: 'Withdrawal amount exceeds the 24 hour platform limit' },
  131088: {
    cause: 'limit',
    text: 'The withdrawal amount exceeds the remaining withdrawal limit of your identity verification level',
  },
  131086: { cause: 'limit', text: 'Withdrawal amount exceeds risk limit' },
  131089: { cause: 'locked', text: 'User sensitive operation, withdrawal is prohibited within 24 hours' },
  131090: { cause: 'locked', text: 'User withdraw has been banned' },
  131096: { cause: 'other', text: 'Withdraw amount does not satisfy the lower limit or upper limit' },
  131066: {
    cause: 'address',
    text: 'This address does not support withdrawals for the time being. Please switch to another address for withdrawing',
    action:
      'Bybit does not accept withdrawals to the hot wallet address for now, and fundkit sends only there: check the hot wallet in the Bybit withdrawal address book, then prepare again later',
  },
  131002: {
    cause: 'other',
    text: 'Bybit documents two meanings for this code: Parameter error; or Withdraw address chain or destination tag are not equal',
    action:
      'Check that the hot wallet address is saved in the Bybit withdrawal address book for this chain, as an entry for USDT on that network, then prepare again',
  },
  131004: { cause: 'other', text: 'KYC needed (identity verification)' },
  131065: {
    cause: 'other',
    text: 'Your KYC information is incomplete, please go to the KYC information page of the web or app to complete the information',
  },
  131067: { cause: 'other', text: 'Travel rule verification failed, please contact the target exchange' },
  131068: {
    cause: 'other',
    text: 'Travel rule information is insufficient, please provide additional details',
  },
  131069: {
    cause: 'other',
    text: 'Travel rule: unable to withdraw to the receipt, please contact the target exchange',
  },
  131070: {
    cause: 'other',
    text: "Travel rule: the recipient's name is mismatched with the targeted exchange",
  },
  131071: { cause: 'other', text: 'Travel rule: the recipient has not undergone KYC verification' },
  131072: {
    cause: 'other',
    text: 'Travel rule: your withdrawal currency is not supported by the target exchange',
  },
  131073: {
    cause: 'other',
    text: 'Travel rule: your withdrawal address has not been included in the target exchange',
  },
  131074: { cause: 'other', text: 'Travel rule: beneficiary info is required' },
  131075: { cause: 'other', text: 'InternalAddressCannotBeYourself' },
  131076: { cause: 'other', text: 'internal transfer not support subaccounts' },
  131077: { cause: 'other', text: 'receive user not exist' },
  131078: { cause: 'other', text: 'receive user deposit has been banned' },
  131079: { cause: 'other', text: 'receive user need kyc' },
  131080: { cause: 'other', text: 'User left retry times is zero' },
  131081: { cause: 'other', text: 'Do not input memo/tag, please' },
  131084: { cause: 'other', text: 'Withdraw failed because of Uta Upgrading' },
  131087: {
    cause: 'other',
    text: 'your current account spot risk level is too high, withdrawal is prohibited, please adjust and try again',
  },
  131091: { cause: 'other', text: 'Blocked login status does not allow withdrawals' },
  131092: { cause: 'other', text: 'User status is abnormal' },
  131094: { cause: 'other', text: 'UserId is not in the whitelist' },
  10001: { cause: 'other', text: 'Request parameter error' },
  10002: { cause: 'other', text: 'The request time exceeds the time window range.' },
  10003: {
    cause: 'other',
    text: 'API key is invalid. Check whether the key and domain are matched',
  },
  10004: { cause: 'other', text: 'Error sign, please check your signature generation algorithm.' },
  10006: { cause: 'other', text: 'Too many visits. Exceeded the API Rate Limit.' },
  10007: { cause: 'other', text: 'User authentication failed.' },
  10008: { cause: 'other', text: 'Common banned, please check your account mode' },
  10009: {
    cause: 'other',
    text: 'Service Restricted: Access is currently unavailable for your region.',
  },
  10017: { cause: 'other', text: 'Route not found.' },
  10024: { cause: 'other', text: 'Compliance rules triggered' },
  10027: { cause: 'other', text: 'Transactions are banned.' },
  10028: { cause: 'other', text: 'The API can only be accessed by unified account users.' },
});
const STATUS = Object.freeze({
  SecurityCheck: ['pending', 'SecurityCheck'],
  Pending: ['pending', 'Pending'],
  MoreInformationRequired: [
    'pending',
    'MoreInformationRequired (Bybit needs more information from the owner)',
  ],
  success: ['success', 'success'],
  BlockchainConfirmed: ['success', 'BlockchainConfirmed'],
  CancelByUser: ['failed', 'CancelByUser'],
  Reject: ['failed', 'Reject'],
  Fail: ['failed', 'Fail'],
});
const MONTH_MS = 30 * 24 * 60 * 60_000;
const PAGES = 10;
// The record fields fundkit decides on: two rows with one withdrawId that differ in one of them are unknown.
const DECIDING = ['status', 'amount', 'chain', 'toAddress', 'txID'];

/** A row's withdrawId as a key, or null when it has none (such a row is never merged with another). */
function idOf(row) {
  const id = row?.withdrawId;
  return (typeof id === 'string' && id !== '') || typeof id === 'number' ? String(id) : null;
}

function conflictOutcome(id, extra = {}) {
  return {
    state: 'unknown',
    ...extra,
    exchangeText: `the Bybit withdrawal records list withdrawal ${id} more than once with different status, amount, chain, address or transaction id`,
  };
}

/** `answer.result`, or a BAD_RESPONSE hold (ccxt raises on a non-zero retCode itself). */
function resultOf(answer, what) {
  if (!answer || typeof answer.result !== 'object' || answer.result === null) {
    throw hold('BAD_RESPONSE', `${what} has no result`);
  }
  return answer.result;
}

export function createBybitWithdrawals(client, transfers) {
  const tracked = tracksWireTypes(client);

  function rowOutcome(row) {
    const problem = typeProblem(row, 'status', 'string', { tracked });
    if (problem) {
      return { state: 'unknown', exchangeText: `the Bybit withdrawal record status is ${problem}` };
    }
    const outcome = statusOutcome(LABEL, STATUS, row.status, { exchangeId: String(row.withdrawId) });
    if (outcome.state === 'success') {
      outcome.txId = typeof row.txID === 'string' ? row.txID : null;
      outcome.txHash = txHashOf(row.txID);
      if (typeof row.withdrawFee === 'string') outcome.fee = row.withdrawFee;
    }
    return outcome;
  }

  /**
   * The rows of one or more record pages, each withdrawId counted once (follow-up spec v1, decision 1): `conflict`
   * when two rows with one withdrawId differ in a field fundkit decides on. With `paged`, `nextPageCursor` is
   * followed until it is empty, repeats a cursor of this read, or its page adds no new row (end of list), up to
   * PAGES pages; without it, one request (Bybit's example answers carry a non-empty cursor even when complete).
   */
  async function records(params, { paged }) {
    const rows = [];
    const byId = new Map();
    const used = new Set();
    let conflict = null;
    let cursor;
    for (let page = 0; page < PAGES; page += 1) {
      const result = resultOf(
        await client.privateGetV5AssetWithdrawQueryRecord({ ...params, ...(cursor ? { cursor } : {}) }),
        'the Bybit withdrawal records',
      );
      let added = 0;
      for (const row of rowsOf(result.rows, 'the Bybit withdrawal records')) {
        const id = idOf(row);
        const seen = id === null ? undefined : byId.get(id);
        if (seen) {
          if (!conflict && DECIDING.some((field) => seen[field] !== row[field])) conflict = id;
          continue;
        }
        if (id !== null) byId.set(id, row);
        rows.push(row);
        added += 1;
      }
      if (!paged) return { rows, conflict, complete: true };
      const next =
        typeof result.nextPageCursor === 'string' && result.nextPageCursor !== ''
          ? result.nextPageCursor
          : null;
      if (!next || used.has(next) || added === 0) return { rows, conflict, complete: true };
      used.add(next);
      cursor = next;
    }
    return { rows, conflict, complete: false };
  }

  return {
    exchange: 'bybit',
    label: LABEL,
    feeMode: 'on_top',
    feeModeText: 'feeType=0: the amount is what arrives and Bybit adds the fee',
    whereToCheck: 'the Bybit withdrawal records (Assets > History > Withdraw)',
    detect: () => transfers.detect(),
    source: () => ({ account: 'FUND', label: 'Funding' }),
    available: (context) => transfers.depositAvailable(context),
    clientIdFor: (withdrawalId) => withdrawalId.slice(3),

    async config(network) {
      const result = resultOf(
        await client.privateGetV5AssetCoinQueryInfo({ coin: COIN }),
        'the Bybit coin info',
      );
      const coin = only(
        rowsOf(result.rows, 'the Bybit coin info').filter((entry) => entry.coin === COIN),
        'USDT entry in the Bybit coin info',
      );
      const row = only(
        rowsOf(coin.chains, 'the Bybit USDT chains').filter((entry) => entry.chain === network.ids.bybit),
        `Bybit USDT chain ${network.ids.bybit}`,
      );
      if (!contractMatches(network, row, 'contractAddress', { tracked })) {
        throw hold(
          'CONTRACT_MISMATCH',
          `Bybit ${network.ids.bybit} USDT contract is not ${network.usdt} (${network.label})`,
        );
      }
      const flag = typeProblem(row, 'chainWithdraw', 'string', { tracked });
      if (flag || !['0', '1'].includes(row.chainWithdraw)) {
        throw configUnreadable(LABEL, network, 'chainWithdraw', flag ?? JSON.stringify(row.chainWithdraw));
      }
      const base = {
        chain: network.ids.bybit,
        minimum: configDecimal(LABEL, network, row, 'withdrawMin', 'withdrawMin', { tracked }),
        minimumField: 'chains withdrawMin',
        precision: precisionDigits(LABEL, network, row, 'minAccuracy', 'minAccuracy', { tracked }),
        readAt: new Date().toISOString(),
      };
      if (row.withdrawFee === '' && !typeProblem(row, 'withdrawFee', 'string', { tracked })) {
        return {
          ...base,
          enabled: false,
          reason: `Bybit publishes no withdrawal fee for USDT on ${network.label}: it does not support withdrawal there`,
          fee: '0',
          feeField: 'chains withdrawFee',
        };
      }
      const fee = fixedFee(
        LABEL,
        network,
        row,
        'withdrawFee',
        'withdrawFee',
        [{ row, key: 'withdrawPercentageFee', field: 'withdrawPercentageFee' }],
        { tracked },
      );
      return {
        ...base,
        enabled: row.chainWithdraw === '1',
        reason: `Bybit has USDT withdrawals on ${network.label} suspended now (chainWithdraw "0")`,
        fee,
        feeField: 'chains withdrawFee',
      };
    },

    async send(record) {
      const { plan } = record;
      let answer;
      try {
        answer = await client.privatePostV5AssetWithdrawCreate({
          coin: COIN,
          chain: plan.network.exchangeChain,
          address: plan.hotWallet,
          amount: plan.amount,
          timestamp: Date.now(),
          forceChain: 1,
          accountType: 'FUND',
          feeType: 0,
          requestId: record.clientId,
        });
      } catch (error) {
        const outcome = failedSend(LABEL, errorCode(error, 'retCode'), CODES, error);
        // One code can carry more than one documented cause (131002): a refusal quotes Bybit's own retMsg too.
        const message = errorBody(error)?.retMsg;
        if (outcome.state !== 'refused' || typeof message !== 'string' || message === '') return outcome;
        return { ...outcome, exchangeText: `${outcome.exchangeText}; Bybit says "${message}"` };
      }
      const id = answer?.result?.id;
      if (typeof id !== 'string' || id === '') {
        return { state: 'unknown', exchangeText: 'the Bybit answer carries no withdrawal id' };
      }
      return { state: 'pending', exchangeId: id, exchangeText: `Bybit accepted the withdrawal (id ${id})` };
    },

    /** By withdrawID when the answer gave one; otherwise by address, chain, amount and time (decision 5). */
    async resolve(record, { claimed = new Set(), open = [] } = {}) {
      const { plan } = record;
      const id = record.outcome?.exchangeId;
      if (id) {
        const { rows, conflict } = await records({ withdrawID: id }, { paged: false });
        if (conflict !== null) return conflictOutcome(conflict, { exchangeId: id });
        const own = rows.filter((row) => String(row.withdrawId) === id);
        if (own.length === 1) return rowOutcome(own[0]);
        return {
          state: 'unknown',
          notListed: true,
          exchangeId: id,
          exchangeText: `Bybit accepted the withdrawal (id ${id}) but its withdrawal records do not list it yet`,
        };
      }
      const start = Date.parse(record.journaledAt) - CLOCK_SLACK_MS;
      const { rows, conflict, complete } = await records(
        {
          coin: COIN,
          withdrawType: 0,
          startTime: start,
          endTime: Math.min(Date.now(), start + MONTH_MS - CLOCK_SLACK_MS),
          limit: 50,
        },
        { paged: true },
      );
      if (conflict !== null) return conflictOutcome(conflict);
      const matching = rows.filter(
        (row) =>
          row.chain === plan.network.exchangeChain &&
          sameAddress(row.toAddress, plan.hotWallet) &&
          typeof row.amount === 'string' &&
          /^\d+(?:\.\d+)?$/.test(row.amount) &&
          compareDecimal(row.amount, plan.amount) === 0 &&
          /^\d+$/.test(String(row.createTime)),
      );
      const { row, reason } = soleRow(matching, {
        idOf: (entry) => String(entry.withdrawId),
        timeOf: (entry) => Number(entry.createTime),
        record,
        claimed,
        open,
      });
      if (row) return { ...rowOutcome(row), historyId: String(row.withdrawId) };
      return {
        state: 'unknown',
        notListed: true,
        exchangeText: `the Bybit withdrawal records show ${reason}${complete ? '' : ' in the pages read'}`,
      };
    },
  };
}
