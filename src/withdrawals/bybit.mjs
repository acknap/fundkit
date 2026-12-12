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
//   requestId, so a withdrawal whose answer was lost is matched by address, chain, amount and time.
// - https://bybit-exchange.github.io/docs/v5/enum#withdrawstatus: SecurityCheck, Pending, success, CancelByUser,
//   Reject, Fail, BlockchainConfirmed, MoreInformationRequired, Unknown ("a rare status").
// - https://bybit-exchange.github.io/docs/v5/error: 10005 "Permission denied, please check your API key
//   permissions."; 10010 "Unmatched IP, please check your API key's bound IP addresses."; 131083 "Withdraw only
//   allowed from address book"; 131085 "Withdrawal amount is greater than your availale balance"; 131086, 131088,
//   131095 limits; 131089 "User sensitive operation, withdrawal is prohibited within 24 hours"; 131090 "User
//   withdraw has been banned"; 131093 "The withdrawal address is not in the whitelist"; 131096 "Withdraw amount does
//   not satify the lower limit or upper limit"; 131097 "Withdrawal of this currency has been closed"; 131098
//   "Withdrawal currently is not availble from new address".

import { compareDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import { COIN, contractMatches, only, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import { CLOCK_SLACK_MS } from '../transfers/common.mjs';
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

  async function records(params) {
    const rows = [];
    let cursor;
    for (let page = 0; page < PAGES; page += 1) {
      const result = resultOf(
        await client.privateGetV5AssetWithdrawQueryRecord({ ...params, ...(cursor ? { cursor } : {}) }),
        'the Bybit withdrawal records',
      );
      rows.push(...rowsOf(result.rows, 'the Bybit withdrawal records'));
      cursor =
        typeof result.nextPageCursor === 'string' && result.nextPageCursor !== ''
          ? result.nextPageCursor
          : null;
      if (!cursor) return { rows, complete: true };
    }
    return { rows, complete: false };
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
        return failedSend(LABEL, errorCode(error, 'retCode'), CODES, error);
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
        const { rows } = await records({ withdrawID: id });
        const own = rows.filter((row) => String(row.withdrawId) === id);
        if (own.length === 1) return rowOutcome(own[0]);
        return {
          state: 'unknown',
          notListed: own.length === 0,
          exchangeId: id,
          exchangeText: `Bybit accepted the withdrawal (id ${id}) but its withdrawal records list ${own.length === 0 ? 'it not yet' : `it ${own.length} times`}`,
        };
      }
      const start = Date.parse(record.journaledAt) - CLOCK_SLACK_MS;
      const { rows, complete } = await records({
        coin: COIN,
        withdrawType: 0,
        startTime: start,
        endTime: Math.min(Date.now(), start + MONTH_MS - CLOCK_SLACK_MS),
        limit: 50,
      });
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
