// MEXC transfers between the spot account (SPOT) and the futures account (FUTURES) (spec Phase B,
// decision 2). MEXC takes no client id: a transfer whose answer was lost is matched in the transfer history
// by direction, amount and time.
//
// Sources (read 2026-12-11):
// - https://mexcdevelop.github.io/apidocs/spot_v3_en/ "User Universal Transfer": POST /api/v3/capital/transfer
//   (Permission: SPOT_TRANSFER_WRITE) {fromAccountType, toAccountType ("SPOT","FUTURES"), asset, amount};
//   answer tranId. "Query User Universal Transfer History" GET /api/v3/capital/transfer (SPOT_TRANSFER_READ;
//   fromAccountType, toAccountType, startTime, endTime, page, size max 100): rows {tranId, asset, amount,
//   fromAccountType, toAccountType, status, timestamp}; "Query User Universal Transfer History (by tranId)"
//   GET /api/v3/capital/transfer/tranId. The only status shown is "SUCCESS"; any other is unknown.
//   "Account Information" GET /api/v3/account: balances[] {asset, free}.
// - Error codes (same page): 401 "No authority"; 10101 "Insufficient balance", 10100, 10102, 10103, 10096
//   "amount decimal places is too long", 10097, 10206 "transfer is disabled", 10211 "transfer is forbidden";
//   10200 "transfer operation processing".
// - https://mexcdevelop.github.io/apidocs/contract_v1_en/ "Get the user's single currency asset information"
//   GET api/v1/private/account/asset/{currency} (page last modified 2025-11-20, read 2026-12-11): response
//   parameters "availableBalance decimal available balance" and "cashBalance decimal drawable balance", both
//   JSON numbers in the example ("availableBalance" : 0.03176562, "cashBalance" : 0.03176562). The figure
//   transferable out of FUTURES is the smaller of the two (spec v2, decision 2); each is read exactly from its
//   JSON-number text on the wire, in plain decimal or exponent syntax (spec v3, decision 4: `exactWireDecimal`,
//   `numberOnly`); a missing field, a sign or a JSON string holds TRANSFER_AVAILABLE_UNREADABLE. `availableCash` is not
//   documented there and is not read. No documented precision: 8.

import { compareDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import { COIN, DECIMAL, integerOf, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import {
  codeOf,
  DEFAULT_PRECISION,
  decimalField,
  errorBody,
  exactWireDecimal,
  failedOutcome,
  ownRow,
  rivalsOf,
} from './common.mjs';

const LABEL = 'MEXC';
const refused = (text) => ({ state: 'refused', text });
const CODES = Object.freeze({
  401: { state: 'refused', text: 'No authority', permission: 'SPOT_TRANSFER_WRITE' },
  10096: refused('amount decimal places is too long'),
  10097: refused('amount is error'),
  10100: refused('this currency transfer is not supported'),
  10101: refused('Insufficient balance'),
  10102: refused('amount cannot be zero or negative'),
  10103: refused('this account transfer is not supported'),
  10206: refused('transfer is disabled'),
  10211: refused('transfer is forbidden'),
  10200: { state: 'pending', text: 'transfer operation processing' },
});

export function createMexcTransfers(client) {
  const tracked = tracksWireTypes(client);

  function rowOutcome(row) {
    const exchangeId = String(row.tranId);
    if (row.status === 'SUCCESS') {
      return { state: 'done', exchangeId, exchangeCode: 'SUCCESS', exchangeText: 'SUCCESS' };
    }
    return {
      state: 'unknown',
      exchangeId,
      exchangeText: `MEXC transfer status ${JSON.stringify(row.status ?? null)} (undocumented)`,
    };
  }

  async function byTranId(tranId) {
    const row = await client.spotPrivateGetCapitalTransferTranId({ tranId });
    if (row?.tranId !== tranId) {
      return { state: 'unknown', exchangeId: tranId, exchangeText: 'MEXC does not list this tranId yet' };
    }
    return rowOutcome(row);
  }

  /**
   * A transfer without a tranId: the history row of its accounts and amount after its journaled time (decision
   * 6); a row another transfer holds (`claimed`) is no candidate, and an open transfer without a tranId may own
   * one.
   */
  async function matchHistory(record, { claimed = new Set(), open = [] } = {}) {
    const since = Date.parse(record.createdAt);
    let answer = await client.spotPrivateGetCapitalTransfer({
      fromAccountType: record.from,
      toAccountType: record.to,
      startTime: since,
      endTime: Date.now() + 60_000,
      page: 1,
      size: 100,
    });
    if (Array.isArray(answer) && answer.length === 1) [answer] = answer;
    const rows = rowsOf(answer?.rows, 'the MEXC transfer history');
    const matches = rows.filter(
      (row) =>
        row.asset === COIN &&
        row.fromAccountType === record.from &&
        !typeProblem(row, 'timestamp', 'integer', { tracked }) &&
        integerOf(row.timestamp) >= since &&
        !typeProblem(row, 'amount', 'string', { tracked }) &&
        DECIMAL.test(row.amount) &&
        compareDecimal(row.amount, record.amount) === 0,
    );
    const { row, reason } = ownRow(matches, {
      idOf: (entry) => entry.tranId,
      timeOf: (entry) => integerOf(entry.timestamp),
      record,
      claimed,
      rivals: rivalsOf(record, open, (other) => Boolean(other.outcome?.exchangeId)),
    });
    if (row) return rowOutcome(row);
    return { state: 'unknown', exchangeText: `the MEXC transfer history shows ${reason}` };
  }

  return {
    exchange: 'mexc',
    label: LABEL,
    precision: DEFAULT_PRECISION,
    whereToCheck: 'the MEXC transfer history (Assets > Transfer history)',
    clientIdFor: () => null,

    async detect() {
      return { mode: 'standard', modeText: 'standard', deposit: 'SPOT', trading: 'FUTURES', needed: true };
    },

    route(context, direction) {
      return direction === 'to_trading' ? { from: 'SPOT', to: 'FUTURES' } : { from: 'FUTURES', to: 'SPOT' };
    },

    async depositAvailable() {
      const account = await client.spotPrivateGetAccount();
      const rows = rowsOf(account?.balances, 'the MEXC spot balances').filter((row) => row.asset === COIN);
      if (rows.length > 1) throw hold('AMBIGUOUS_ROWS', 'MEXC lists USDT twice in the spot balances');
      if (rows.length === 0) return { amount: '0', field: 'spot balances (no USDT listed)' };
      return {
        amount: decimalField(rows[0], 'free', 'MEXC spot USDT free', { tracked }),
        field: 'spot free',
      };
    },

    async tradingTransferable() {
      const answer = await client.contractPrivateGetAccountAssetCurrency({ currency: COIN });
      if (answer?.success !== true || answer.data === null || typeof answer.data !== 'object') {
        throw hold(
          'TRANSFER_AVAILABLE_UNREADABLE',
          'the MEXC futures asset answer has no data. Nothing was moved.',
        );
      }
      const available = exactWireDecimal(
        answer.data,
        'availableBalance',
        'MEXC futures asset availableBalance',
        { numberOnly: true },
      );
      const cash = exactWireDecimal(answer.data, 'cashBalance', 'MEXC futures asset cashBalance', {
        numberOnly: true,
      });
      return {
        amount: compareDecimal(available, cash) <= 0 ? available : cash,
        field: 'the smaller of availableBalance and cashBalance (/api/v1/private/account/asset/USDT)',
      };
    },

    async send(record) {
      let answer;
      try {
        answer = await client.spotPrivatePostCapitalTransfer({
          fromAccountType: record.from,
          toAccountType: record.to,
          asset: COIN,
          amount: record.amount,
        });
      } catch (error) {
        return failedOutcome(LABEL, codeOf(errorBody(error), 'code'), CODES, error);
      }
      const row = Array.isArray(answer) && answer.length === 1 ? answer[0] : answer;
      if (typeof row?.tranId !== 'string' || row.tranId === '') {
        return { state: 'unknown', exchangeText: 'the MEXC answer has no tranId' };
      }
      try {
        return await byTranId(row.tranId);
      } catch {
        return {
          state: 'unknown',
          exchangeId: row.tranId,
          exchangeText: 'MEXC accepted the transfer; it could not be read back now',
        };
      }
    },

    resolve(record, others) {
      const tranId = record.outcome?.exchangeId;
      return tranId ? byTranId(tranId) : matchHistory(record, others);
    },
  };
}
