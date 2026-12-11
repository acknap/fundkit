// WhiteBIT transfers between the main balance and the collateral balance (spec Phase B, decision 2). WhiteBIT
// takes no client id and answers an accepted transfer with 201 and no identifier; its transfer history
// confirms it.
//
// Sources (read 2026-12-11), https://docs.whitebit.com/api-reference/:
// - account-wallet/transfer-between-balances.md: POST /api/v4/main-account/transfer {from, to (main, spot,
//   collateral), ticker, amount ("Max precision = 8")}. "A `201` response means WhiteBIT accepted the transfer:
//   the funds move after the response, and the response carries no transfer identifier. After a timeout or a
//   `5xx` response, the transfer can still complete, so check Get transfer history ... A matching record means
//   the transfer completed ... do not resend automatically." 422 codes: 1 and 2 (transfers or the currency
//   disabled), 3 "not enough balance"; validation failures answer code 0.
// - account-wallet/get-transfer-history.md: POST /api/v4/main-account/transfer/history {from_balance,
//   to_balance, limit, offset}: data[] {id, currency, amount, from_balance, to_balance, created_at (seconds)},
//   "Every returned transfer is completed"; the endpoint "requires an API key with the Balance transfer
//   permission".
// - account-wallet/main-balance.md: POST /api/v4/main-account/balance (ticker): main_balance, and
//   pending_deposit_amount, which "cannot be ... moved to the collateral balance" until confirmed.
// - trading/collateral-account-balance-summary.md: availableWithoutBorrow; trading/collateral-account-summary.md:
//   freeMargin. The transferable figure is the smaller of the two (decision 2).
// - https://docs.whitebit.com/llms-full.txt: "403 — insufficient permissions (verify API key permissions)".

import { compareDecimal, subtractDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import { COIN, DECIMAL, integerOf, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import { decimalField, errorBody, minDecimal, ownRow, rivalsOf } from './common.mjs';

const LABEL = 'WhiteBIT';
const PERMISSION = 'Balance transfer';
const REFUSALS = Object.freeze({
  0: 'Validation failed',
  1: 'transfers from trade to main are disabled, or withdraw of this currency is disabled',
  2: 'transfers from main to trade are disabled, or deposit of this currency is disabled',
  3: 'not enough balance',
});

/** Decision 6 for WhiteBIT: 403 is a missing permission, a 400/422 with a documented code a refusal. */
function failure(error) {
  const status = error?.httpStatus;
  const body = errorBody(error);
  const code = body && Number.isInteger(body.code) ? body.code : null;
  if (status === 403) {
    return {
      state: 'refused',
      error: 'TRANSFER_PERMISSION_MISSING',
      permission: PERMISSION,
      exchangeCode: 'HTTP 403',
      exchangeText: 'insufficient permissions',
    };
  }
  if ((status === 400 || status === 422) && code !== null && Object.hasOwn(REFUSALS, code)) {
    return { state: 'refused', exchangeCode: `${status}/${code}`, exchangeText: REFUSALS[code] };
  }
  return {
    state: 'unknown',
    ...(status ? { exchangeCode: `HTTP ${status}${code === null ? '' : `/${code}`}` } : {}),
    exchangeText: status
      ? `WhiteBIT answered HTTP ${status}, not a documented refusal`
      : `no answer from WhiteBIT (${error?.name ?? 'error'})`,
  };
}

export function createWhitebitTransfers(client) {
  const tracked = tracksWireTypes(client);

  /**
   * The history row of the record's balances and amount after its journaled time (decision 6); a row another
   * transfer holds (`claimed`) is no candidate, and a row carries no transfer's id, so every open transfer of
   * these balances and amount may own one (ownRow).
   */
  async function matchHistory(record, { claimed = new Set(), open = [] } = {}, accepted = false) {
    const since = Math.floor(Date.parse(record.createdAt) / 1000);
    const answer = await client.fetch2('main-account/transfer/history', ['v4', 'private'], 'POST', {
      from_balance: record.from,
      to_balance: record.to,
      limit: 100,
      offset: 0,
    });
    const rows = rowsOf(answer?.data, 'the WhiteBIT transfer history');
    const matches = rows.filter(
      (row) =>
        row.currency === COIN &&
        row.from_balance === record.from &&
        row.to_balance === record.to &&
        !typeProblem(row, 'created_at', 'integer', { tracked }) &&
        integerOf(row.created_at) >= since &&
        !typeProblem(row, 'amount', 'string', { tracked }) &&
        DECIMAL.test(row.amount) &&
        compareDecimal(row.amount, record.amount) === 0,
    );
    const { row, reason } = ownRow(matches, {
      idOf: (entry) => entry.id,
      timeOf: (entry) => integerOf(entry.created_at) * 1000,
      record,
      claimed,
      rivals: rivalsOf(record, open),
    });
    if (row) {
      return {
        state: 'done',
        exchangeId: String(row.id),
        exchangeText: 'listed in the WhiteBIT transfer history',
      };
    }
    if (accepted && matches.length === 0) {
      return {
        state: 'pending',
        exchangeCode: 'HTTP 201',
        exchangeText: 'WhiteBIT accepted the transfer (201); it is not in the transfer history yet',
      };
    }
    return { state: 'unknown', exchangeText: `the WhiteBIT transfer history shows ${reason}` };
  }

  return {
    exchange: 'whitebit',
    label: LABEL,
    precision: 8,
    whereToCheck: 'the WhiteBIT transfer history (Balances > History > Transfers)',
    clientIdFor: () => null,

    async detect() {
      return { mode: 'standard', modeText: 'standard', deposit: 'main', trading: 'collateral', needed: true };
    },

    route(context, direction) {
      return direction === 'to_trading'
        ? { from: 'main', to: 'collateral' }
        : { from: 'collateral', to: 'main' };
    },

    /** main_balance less pending_deposit_amount (held deposits cannot move to collateral). */
    async depositAvailable() {
      const balance = await client.v4PrivatePostMainAccountBalance({ ticker: COIN });
      const main = decimalField(balance, 'main_balance', 'WhiteBIT main_balance', { tracked });
      const held =
        balance && Object.hasOwn(balance, 'pending_deposit_amount')
          ? decimalField(balance, 'pending_deposit_amount', 'WhiteBIT pending_deposit_amount', { tracked })
          : '0';
      return { amount: subtractDecimal(main, held), field: 'main_balance less pending_deposit_amount' };
    },

    async tradingTransferable() {
      const rows = rowsOf(
        await client.v4PrivatePostCollateralAccountBalanceSummary({ ticker: COIN }),
        'the WhiteBIT collateral balance summary',
      ).filter((row) => row.asset === COIN);
      if (rows.length !== 1) {
        throw hold(
          'TRANSFER_AVAILABLE_UNREADABLE',
          `WhiteBIT lists ${rows.length} USDT collateral rows. Nothing was moved.`,
        );
      }
      const own = decimalField(rows[0], 'availableWithoutBorrow', 'WhiteBIT availableWithoutBorrow', {
        tracked,
      });
      const summary = await client.v4PrivatePostCollateralAccountSummary({});
      const free = decimalField(summary, 'freeMargin', 'WhiteBIT freeMargin', { tracked });
      return { amount: minDecimal(own, free), field: 'the smaller of availableWithoutBorrow and freeMargin' };
    },

    async send(record, context, others) {
      try {
        await client.v4PrivatePostMainAccountTransfer({
          from: record.from,
          to: record.to,
          ticker: COIN,
          amount: record.amount,
        });
      } catch (error) {
        return failure(error);
      }
      try {
        return await matchHistory(record, others, true);
      } catch {
        return {
          state: 'pending',
          exchangeCode: 'HTTP 201',
          exchangeText: 'WhiteBIT accepted the transfer (201); its history could not be read now',
        };
      }
    },

    resolve(record, others) {
      return matchHistory(record, others, record.outcome?.exchangeCode === 'HTTP 201');
    },
  };
}
