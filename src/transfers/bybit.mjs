// Bybit transfers between the Funding account (`FUND`) and the unified trading account (`UNIFIED`) of a UTA
// 1.0/2.0 account (spec Phase B, decision 2).
//
// Sources (read 2026-12-11):
// - https://bybit-exchange.github.io/docs/v5/account/account-info: `unifiedMarginStatus` (integer);
//   https://bybit-exchange.github.io/docs/v5/enum: 1 Classic account, 3 UTA 1.0, 4 UTA 1.0 (pro), 5 UTA 2.0,
//   6 UTA 2.0 (pro); transferStatus SUCCESS, PENDING, FAILED.
// - https://bybit-exchange.github.io/docs/v5/asset/transfer/create-inter-transfer: POST
//   /v5/asset/transfer/inter-transfer {transferId "UUID. Please manually generate a UUID", coin, amount,
//   fromAccountType, toAccountType}; answer {transferId, status: STATUS_UNKNOWN, SUCCESS, PENDING, FAILED}.
// - https://bybit-exchange.github.io/docs/v5/asset/transfer/inter-transfer-list: GET
//   /v5/asset/transfer/query-inter-transfer-list?transferId=...: list[] {transferId, coin, amount, status}.
// - https://bybit-exchange.github.io/docs/v5/asset/balance/account-coin-balance: GET
//   /v5/asset/transfer/query-account-coin-balance (accountType FUND, coin USDT): balance.transferBalance
//   "Transferable balance".
// - https://bybit-exchange.github.io/docs/v5/account/unified-trans-amnt: GET /v5/account/withdrawal
//   (coinName USDT): availableWithdrawal "Transferable amount for the 1st coin in the request".
// - https://bybit-exchange.github.io/docs/v5/error: 10005 "Permission denied, please check your API key
//   permissions."; 131206 "cannot be transfer", 131208 "Forbid transfer", 131210 "Amount accuracy error",
//   131211, 131212 "Insufficient balance", 131213, 131215 "Amount error", 131228, 131229, 131231, 131232;
//   131214 "TransferId exist" is not a refusal (the transfer may exist). No documented precision: 8.

import { hold } from '../errors.mjs';
import { COIN, integerOf, requireType, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import { codeOf, DEFAULT_PRECISION, decimalField, errorBody, failedOutcome } from './common.mjs';

const LABEL = 'Bybit';
const REFUSALS = {
  131206: 'cannot be transfer',
  131208: 'Forbid transfer',
  131210: 'Amount accuracy error',
  131211: "fromAccountType can't be the same as toAccountType",
  131212: 'Insufficient balance',
  131213: 'TransferLTV check error',
  131215: 'Amount error',
  131228: 'your balance is not enough. Please check transfer safe amount',
  131229: 'Due to compliance requirements, the current currency is not allowed to transfer',
  131231: 'Transfers into this account are not supported',
  131232: 'Transfers out this account are not supported',
};
const CODES = Object.freeze({
  ...Object.fromEntries(Object.entries(REFUSALS).map(([code, text]) => [code, { state: 'refused', text }])),
  10005: {
    state: 'refused',
    text: 'Permission denied, please check your API key permissions.',
    permission: 'AccountTransfer',
  },
});
const STATUS = Object.freeze({
  SUCCESS: { state: 'done', text: 'SUCCESS' },
  PENDING: { state: 'pending', text: 'PENDING' },
  FAILED: { state: 'refused', text: 'FAILED: Bybit reports the transfer failed' },
});
const UTA = Object.freeze({ 3: 'UTA 1.0', 4: 'UTA 1.0 pro', 5: 'UTA 2.0', 6: 'UTA 2.0 pro' });

/** A UUID (8-4-4-4-12 hex) from a transfer id's 32 hex digits: the same transfer, the same transferId. */
function uuidOf(transferId) {
  const hex = transferId.slice(3);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createBybitTransfers(client) {
  const tracked = tracksWireTypes(client);

  /** The `result` of a Bybit answer with retCode 0. */
  function resultOf(answer, what) {
    requireType(answer, 'retCode', 'integer', { tracked, what });
    if (integerOf(answer.retCode) !== 0) {
      throw hold('BAD_RESPONSE', `${what} answered retCode ${answer.retCode}`);
    }
    if (answer.result === null || typeof answer.result !== 'object') {
      throw hold('BAD_RESPONSE', `${what} has no result object`);
    }
    return answer.result;
  }

  function statusOutcome(row, exchangeId) {
    const problem = typeProblem(row, 'status', 'string', { tracked });
    if (problem) {
      return { state: 'unknown', exchangeId, exchangeText: `the Bybit transfer status is ${problem}` };
    }
    const known = Object.hasOwn(STATUS, row.status) ? STATUS[row.status] : null;
    if (!known) {
      return {
        state: 'unknown',
        exchangeId,
        exchangeCode: row.status,
        exchangeText: `Bybit transfer status ${row.status}`,
      };
    }
    return { state: known.state, exchangeId, exchangeCode: row.status, exchangeText: known.text };
  }

  return {
    exchange: 'bybit',
    label: LABEL,
    precision: DEFAULT_PRECISION,
    whereToCheck: 'the Bybit transfer history (Assets > History > Transfer)',
    clientIdFor: uuidOf,

    async detect() {
      let result;
      try {
        result = resultOf(await client.privateGetV5AccountInfo(), 'the Bybit account info');
      } catch (error) {
        throw hold(
          'ACCOUNT_MODE_UNKNOWN',
          `fundkit cannot read the Bybit account mode (${error?.code === 'BAD_RESPONSE' ? error.message : (errorBody(error)?.retMsg ?? error?.name ?? 'error')}), so it moves nothing. Nothing was moved.`,
        );
      }
      const problem = typeProblem(result, 'unifiedMarginStatus', 'integer', { tracked });
      const status = problem ? undefined : integerOf(result.unifiedMarginStatus);
      if (status === undefined || !Object.hasOwn(UTA, status)) {
        throw hold(
          'ACCOUNT_MODE_UNKNOWN',
          `Bybit unifiedMarginStatus is ${problem ?? JSON.stringify(result.unifiedMarginStatus)}${status === 1 ? ' (classic account)' : ''}; ` +
            'fundkit moves funds only in a unified trading account (3 to 6). Nothing was moved.',
        );
      }
      return {
        mode: `uta-${status}`,
        modeText: UTA[status],
        deposit: 'FUND',
        trading: 'UNIFIED',
        needed: true,
      };
    },

    route(context, direction) {
      return direction === 'to_trading' ? { from: 'FUND', to: 'UNIFIED' } : { from: 'UNIFIED', to: 'FUND' };
    },

    async depositAvailable() {
      const result = resultOf(
        await client.privateGetV5AssetTransferQueryAccountCoinBalance({ accountType: 'FUND', coin: COIN }),
        'the Bybit FUND balance',
      );
      if (result.balance?.coin !== COIN) throw hold('BAD_RESPONSE', 'the Bybit FUND balance is not USDT');
      return {
        amount: decimalField(result.balance, 'transferBalance', 'Bybit FUND transferBalance', { tracked }),
        field: 'query-account-coin-balance transferBalance',
      };
    },

    async tradingTransferable() {
      const result = resultOf(
        await client.privateGetV5AccountWithdrawal({ coinName: COIN }),
        'the Bybit transferable amount',
      );
      return {
        amount: decimalField(
          result,
          'availableWithdrawal',
          'Bybit /v5/account/withdrawal availableWithdrawal',
          { tracked },
        ),
        field: '/v5/account/withdrawal availableWithdrawal',
      };
    },

    async send(record) {
      let result;
      try {
        result = resultOf(
          await client.privatePostV5AssetTransferInterTransfer({
            transferId: record.clientId,
            coin: COIN,
            amount: record.amount,
            fromAccountType: record.from,
            toAccountType: record.to,
          }),
          'the Bybit transfer answer',
        );
      } catch (error) {
        if (error?.code === 'BAD_RESPONSE') return { state: 'unknown', exchangeText: error.message };
        return failedOutcome(LABEL, codeOf(errorBody(error), 'retCode'), CODES, error);
      }
      return statusOutcome(result, record.clientId);
    },

    /** By the client transferId (decision 6). */
    async resolve(record) {
      const result = resultOf(
        await client.privateGetV5AssetTransferQueryInterTransferList({
          transferId: record.clientId,
          coin: COIN,
        }),
        'the Bybit transfer list',
      );
      const rows = rowsOf(result.list, 'the Bybit transfer list').filter(
        (row) => row.transferId === record.clientId,
      );
      if (rows.length !== 1) {
        return {
          state: 'unknown',
          exchangeText:
            rows.length === 0
              ? 'Bybit lists no transfer with this transferId yet'
              : 'Bybit lists this transferId more than once',
        };
      }
      return statusOutcome(rows[0], record.clientId);
    },
  };
}
