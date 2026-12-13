// Binance transfers between the deposit account (Spot `MAIN`, or `FUNDING` when the deposit record says so)
// and the trading account: USDⓈ-M futures (`UMFUTURE`) in a classic account, cross margin in Portfolio
// Margin (PM) and Portfolio Margin Pro (PM Pro) (spec Phase B, decision 2).
//
// Sources (read 2026-12-11):
// - https://github.com/binance/binance-api-swagger (spot_api.yaml): POST /sapi/v1/asset/transfer ("You need
//   to enable `Permits Universal Transfer`", the type enum: MAIN_UMFUTURE, UMFUTURE_MAIN, FUNDING_UMFUTURE,
//   UMFUTURE_FUNDING, MAIN_MARGIN, MARGIN_MAIN, FUNDING_MARGIN, MARGIN_FUNDING; answer {tranId} int64),
//   GET /sapi/v1/asset/transfer (rows asset, amount (string), type, status "CONFIRMED / FAILED / PENDING",
//   tranId (int64), timestamp (ms); last 7 days without times; size max 100; Binance filters by startTime and
//   endTime itself), POST /sapi/v3/asset/getUserAsset
//   ("just for positive data": `free`), POST /sapi/v1/asset/get-funding-asset (`free`), GET
//   /sapi/v1/portfolio/account.
// - https://developers.binance.com/docs/derivatives/portfolio-margin-pro/account/Get-Portfolio-Margin-Pro-Account-Info:
//   `accountType` "PM_1 for PM PRO, PM_2 for PM, PM_3 for PM PRO SPAN".
// - https://developers.binance.com/docs/wallet/error-code: -21001 USER_IS_NOT_UNIACCOUNT "Request ID is not a
//   Portfolio Margin Account."; -5002, -3041, -3005, -3043, -21002 refusals; -5012 TRANSFER_PENDING; -2015
//   REJECTED_MBX_KEY "Invalid API-key, IP, or permissions for action."; -1002 UNAUTHORIZED.
// - USDⓈ-M futures GET /fapi/v3/balance `maxWithdrawAmount`; Portfolio Margin GET /papi/v1/margin/maxWithdraw
//   `amount` and GET /papi/v1/balance `crossMarginBorrowed`; PM Pro GET /fapi/v1/pmAccountInfo
//   `maxWithdrawAmount` and GET /sapi/v1/portfolio/balance `crossMarginBorrowed` (developers.binance.com,
//   derivatives docs). Binance documents no transfer precision: 8 decimals.
// - A transfer's history `timestamp` is a whole second (the documented example "timestamp": 1544433328000; ccxt's
//   recorded answer "timestamp": 1614640878000), so it can be earlier than the journaled time in milliseconds:
//   the history is read from the journaled time less CLOCK_SLACK_MS, and a row without the transfer's tranId is a
//   candidate from the journaled time's whole second on (H2, owner's live check on 652e2fa). tranId is read from
//   its JSON integer token on the wire and compared as that text, never as a JS number.

import { compareDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import { COIN, integerOf, requireType, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes, wireNumberText, wireType } from '../venues/wire.mjs';
import {
  CLOCK_SLACK_MS,
  codeOf,
  DEFAULT_PRECISION,
  decimalField,
  errorBody,
  failedOutcome,
  isZero,
  ownRow,
  rivalsOf,
} from './common.mjs';

const LABEL = 'Binance';
const PERMISSION = 'Permits Universal Transfer';
const CODES = Object.freeze({
  '-5002': { state: 'refused', text: 'ASSET_ASSET_NOT_ENOUGH: You have insufficient balance.' },
  '-3041': { state: 'refused', text: 'BALANCE_NOT_CLEARED: Balance is not enough' },
  '-3005': { state: 'refused', text: 'TRANSFER_OUT_NOT_ALLOWED: Transferring out not allowed.' },
  '-3043': { state: 'refused', text: 'TRANSFER_IN_NOT_ALLOWED: Transferring in not allowed.' },
  '-21002': {
    state: 'refused',
    text: "UNI_ACCOUNT_CANT_TRANSFER_FUTURE: Portfolio Margin Account doesn't support transfer from margin to futures.",
  },
  '-2015': {
    state: 'refused',
    text: 'REJECTED_MBX_KEY: Invalid API-key, IP, or permissions for action.',
    permission: PERMISSION,
  },
  '-1002': {
    state: 'refused',
    text: 'UNAUTHORIZED: You are not authorized to execute this request.',
    permission: PERMISSION,
  },
  '-5012': { state: 'pending', text: 'TRANSFER_PENDING: Asset transfer is in pending.' },
});
const HISTORY = Object.freeze({
  CONFIRMED: { state: 'done', text: 'CONFIRMED' },
  PENDING: { state: 'pending', text: 'PENDING' },
  FAILED: { state: 'refused', text: 'FAILED: Binance reports the transfer failed' },
});
const HISTORY_PAGES = 10;
const MODES = Object.freeze({
  PM_2: { mode: 'pm', modeText: 'Portfolio Margin (PM_2)' },
  PM_1: { mode: 'pmpro', modeText: 'Portfolio Margin Pro (PM_1)' },
  PM_3: { mode: 'pmpro', modeText: 'Portfolio Margin Pro SPAN (PM_3)' },
});

/** The start of the whole second of `ms`: Binance's resolution for a transfer's history timestamp. */
const wholeSecond = (ms) => Math.floor(ms / 1000) * 1000;

/**
 * The exact decimal text of an int64-documented tranId: the JSON integer token as sent (wire.mjs), or the digit
 * string ccxt re-quoted it to; for an untracked row, a safe JS integer. Null for anything else.
 */
function exactTranId(holder) {
  const value = holder?.tranId;
  const sent = wireType(holder, 'tranId');
  if (sent === 'number') {
    const text = wireNumberText(holder, 'tranId');
    return typeof text === 'string' && /^\d+$/.test(text) ? text : null;
  }
  if (sent !== undefined) return null;
  return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
}

function modeUnknown(why) {
  return hold(
    'ACCOUNT_MODE_UNKNOWN',
    `fundkit cannot tell the Binance account mode (${why}), so it moves nothing. Nothing was moved.`,
  );
}

export function createBinanceTransfers(client) {
  const tracked = tracksWireTypes(client);

  /** The USDT row of a Binance balance list, or null when the list has none. */
  function usdtRow(list, what) {
    const rows = rowsOf(Array.isArray(list) ? list : list === undefined ? undefined : [list], what);
    const matching = rows.filter((row) => row.asset === COIN);
    if (matching.length > 1) throw hold('AMBIGUOUS_ROWS', `${what} lists USDT ${matching.length} times`);
    return matching[0] ?? null;
  }

  function typeOf(record) {
    return `${record.from}_${record.to}`;
  }

  /** History rows of this transfer's type from its journaled time on (pages of 100). */
  async function historyRows(record) {
    const since = Date.parse(record.createdAt);
    const rows = [];
    for (let current = 1; current <= HISTORY_PAGES; current += 1) {
      const answer = await client.sapiGetAssetTransfer({
        type: typeOf(record),
        startTime: since - CLOCK_SLACK_MS,
        endTime: Date.now(),
        current,
        size: 100,
      });
      requireType(answer, 'total', 'integer', { tracked, what: 'the Binance transfer history' });
      const page =
        answer.total === 0 && answer.rows === undefined
          ? []
          : rowsOf(answer.rows, 'the Binance transfer history rows');
      rows.push(...page);
      if (page.length < 100 || rows.length >= integerOf(answer.total)) return { rows, complete: true };
    }
    return { rows, complete: false };
  }

  function rowOutcome(row) {
    requireType(row, 'status', 'string', { tracked, what: 'the Binance transfer record' });
    const known = Object.hasOwn(HISTORY, row.status) ? HISTORY[row.status] : null;
    const exchangeId = exactTranId(row);
    if (!known) {
      return {
        state: 'unknown',
        exchangeId,
        exchangeText: `undocumented Binance transfer status ${JSON.stringify(row.status)}`,
      };
    }
    return { state: known.state, exchangeId, exchangeText: known.text, exchangeCode: row.status };
  }

  /**
   * The record's row in the history: by tranId when known, else by amount and time (decision 6), where a row
   * another transfer holds (`claimed`) is no candidate and an open transfer without a tranId may own one.
   */
  async function lookUp(record, { claimed = new Set(), open = [] } = {}) {
    const since = Date.parse(record.createdAt);
    const { rows, complete } = await historyRows(record);
    const usable = rows.filter(
      (row) =>
        exactTranId(row) !== null &&
        !typeProblem(row, 'timestamp', 'integer', { tracked }) &&
        !typeProblem(row, 'amount', 'string', { tracked }),
    );
    const id = record.outcome?.exchangeId;
    if (id) {
      const own = usable.filter((row) => exactTranId(row) === id);
      if (own.length === 1) return rowOutcome(own[0]);
      return {
        state: 'unknown',
        exchangeId: id,
        exchangeText: `Binance accepted the transfer (tranId ${id}) but its transfer history does not list it yet`,
      };
    }
    const matches = usable.filter(
      (row) =>
        row.asset === COIN &&
        integerOf(row.timestamp) >= wholeSecond(since) &&
        /^\d+(?:\.\d+)?$/.test(row.amount) &&
        compareDecimal(row.amount, record.amount) === 0,
    );
    const { row, reason } = ownRow(matches, {
      idOf: (entry) => exactTranId(entry),
      timeOf: (entry) => integerOf(entry.timestamp),
      record,
      claimed,
      rivals: rivalsOf(record, open, (other) => Boolean(other.outcome?.exchangeId)),
    });
    if (row) return rowOutcome(row);
    return {
      state: 'unknown',
      exchangeText: `the Binance transfer history (${typeOf(record)}) shows ${reason}${complete ? '' : ' in the pages read'}`,
    };
  }

  return {
    exchange: 'binance',
    label: LABEL,
    precision: DEFAULT_PRECISION,
    whereToCheck: 'the Binance transfer history (Wallet > Transaction History > Transfer)',
    clientIdFor: () => null,

    /** GET /sapi/v1/portfolio/account: -21001 is a classic account; PM_1/PM_2/PM_3 Portfolio Margin. */
    async detect() {
      let answer;
      try {
        answer = await client.sapiGetPortfolioAccount();
      } catch (error) {
        const body = errorBody(error);
        if (codeOf(body, 'code') === '-21001') {
          return { mode: 'classic', modeText: 'classic', deposit: 'MAIN', trading: 'UMFUTURE', needed: true };
        }
        throw modeUnknown(
          `GET /sapi/v1/portfolio/account failed: ${body ? JSON.stringify(body) : (error?.name ?? 'error')}`,
        );
      }
      const problem = typeProblem(answer, 'accountType', 'string', { tracked });
      if (problem) throw modeUnknown(`accountType is ${problem}`);
      const mode = Object.hasOwn(MODES, answer.accountType) ? MODES[answer.accountType] : null;
      if (!mode) {
        throw modeUnknown(`accountType ${JSON.stringify(answer.accountType)} is not one fundkit knows`);
      }
      return { ...mode, deposit: 'MAIN', trading: 'MARGIN', needed: true };
    },

    /** MAIN or FUNDING (a deposit credited to the Funding wallet) and the mode's trading account. */
    route(context, direction, depositAccount = 'MAIN') {
      const deposit = depositAccount === 'FUNDING' ? 'FUNDING' : 'MAIN';
      return direction === 'to_trading'
        ? { from: deposit, to: context.trading }
        : { from: context.trading, to: deposit };
    },

    async depositAvailable(context, account) {
      if (account === 'FUNDING') {
        const row = usdtRow(
          await client.sapiPostAssetGetFundingAsset({ asset: COIN }),
          'the Binance funding wallet',
        );
        if (!row) return { amount: '0', field: 'funding wallet free (no USDT listed)' };
        return {
          amount: decimalField(row, 'free', 'Binance funding wallet USDT free', { tracked }),
          field: 'funding wallet free',
        };
      }
      const row = usdtRow(
        await client.sapiV3PostAssetGetUserAsset({ asset: COIN }),
        'the Binance spot wallet',
      );
      if (!row) return { amount: '0', field: 'spot wallet free (no USDT listed)' };
      return {
        amount: decimalField(row, 'free', 'Binance spot wallet USDT free', { tracked }),
        field: 'spot wallet free',
      };
    },

    async tradingTransferable(context) {
      if (context.mode === 'classic') {
        const row = usdtRow(await client.fapiPrivateV3GetBalance(), 'the Binance USDⓈ-M futures balance');
        if (!row) {
          throw hold(
            'TRANSFER_AVAILABLE_UNREADABLE',
            'the Binance USDⓈ-M futures balance lists no USDT. Nothing was moved.',
          );
        }
        return {
          amount: decimalField(row, 'maxWithdrawAmount', 'Binance /fapi/v3/balance maxWithdrawAmount', {
            tracked,
          }),
          field: '/fapi/v3/balance maxWithdrawAmount',
        };
      }
      if (context.mode === 'pm') {
        const answer = await client.papiGetMarginMaxWithdraw({ asset: COIN });
        return {
          amount: decimalField(answer, 'amount', 'Binance /papi/v1/margin/maxWithdraw amount', { tracked }),
          field: '/papi/v1/margin/maxWithdraw amount',
        };
      }
      const answer = await client.fapiPrivateGetPmAccountInfo({ asset: COIN });
      return {
        amount: decimalField(answer, 'maxWithdrawAmount', 'Binance pmAccountInfo maxWithdrawAmount', {
          tracked,
        }),
        field: '/fapi/v1/pmAccountInfo maxWithdrawAmount',
      };
    },

    /** Portfolio Margin: no transfer out while USDT is borrowed (decision 2). */
    async beforeToDeposit(context) {
      if (context.mode === 'classic') return;
      const answer =
        context.mode === 'pm'
          ? await client.papiGetBalance({ asset: COIN })
          : await client.sapiGetPortfolioBalance({ asset: COIN });
      const row = usdtRow(answer, 'the Binance Portfolio Margin balance');
      const borrowed = row
        ? decimalField(row, 'crossMarginBorrowed', 'Binance Portfolio Margin USDT crossMarginBorrowed', {
            tracked,
          })
        : '0';
      if (!isZero(borrowed)) {
        throw hold(
          'TRANSFER_BORROWED',
          `Binance shows ${borrowed} USDT borrowed in the Portfolio Margin account (crossMarginBorrowed), so fundkit ` +
            'does not move USDT out of the trading account. Repay it first. Nothing was moved.',
        );
      }
    },

    /** POST /sapi/v1/asset/transfer, then the transfer history for the answer's tranId. */
    async send(record) {
      let answer;
      try {
        answer = await client.sapiPostAssetTransfer({
          type: typeOf(record),
          asset: COIN,
          amount: record.amount,
        });
      } catch (error) {
        const body = errorBody(error);
        const outcome = failedOutcome(LABEL, codeOf(body, 'code'), CODES, error);
        // A code CODES does not list (331020, observed live once): unknown, quoting Binance's msg when it was a
        // JSON string on the wire (the body is parsed JSON); run.mjs safely() redacts it like every text.
        if (outcome.state === 'unknown' && outcome.exchangeCode && typeof body?.msg === 'string') {
          return { ...outcome, exchangeText: `${outcome.exchangeText}: ${JSON.stringify(body.msg)}` };
        }
        return outcome;
      }
      const exchangeId = exactTranId(answer);
      if (exchangeId === null) {
        const problem = typeProblem(answer, 'tranId', 'integer', { tracked }) ?? 'not a JSON integer';
        return { state: 'unknown', exchangeText: `the Binance answer's tranId is ${problem}` };
      }
      try {
        return await lookUp({ ...record, outcome: { exchangeId } });
      } catch {
        return {
          state: 'unknown',
          exchangeId,
          exchangeText: `Binance accepted the transfer (tranId ${exchangeId}); its history could not be read now`,
        };
      }
    },

    resolve(record, others) {
      return lookUp(record, others);
    },
  };
}
