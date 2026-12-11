// Gate transfers between the spot account and the USDT perpetual futures account in the classic account
// mode; in the unified modes (single_currency, multi_currency, portfolio) spot is the unified account and no
// transfer is needed (spec Phase B, decision 2).
//
// Sources (read 2026-12-11): https://www.gate.com/docs/developers/apiv4/en/ and its generated SDK docs
// https://github.com/gateio/gateapi-go/blob/master/docs/ (UnifiedApi.md, UnifiedModeSet.md, WalletApi.md,
// Transfer.md, TransactionId.md, TransferOrderStatus.md, SpotAccount.md, FuturesAccount.md, FuturesApi.md,
// FuturesAccountBook.md):
// - GET /unified/unified_mode: mode "classic", "multi_currency", "portfolio", "single_currency".
// - GET /spot/accounts?currency=USDT: `available`. GET /futures/usdt/accounts: `available` "Available balance
//   for transferring or trading".
// - POST /wallet/transfers {currency, from, to, amount, settle}: TransactionId {tx_id}; GET /wallet/order_status
//   (tx_id): status "PENDING - Processing, SUCCESS - Transfer successful, FAIL - Transfer failed".
// - GET /futures/usdt/account_book?type=dnw: rows {time (float, seconds), change (string), type, id}; dnw is
//   "Deposit and withdrawal", a transfer into or out of the futures account.
// - Error labels: READ_ONLY "API key is read-only", FORBIDDEN "Account has no permission to request operation"
//   (the key's Wallet read-write permission); BALANCE_NOT_ENOUGH, FUTURES_BALANCE_NOT_ENOUGH,
//   INSUFFICIENT_AVAILABLE, MARGIN_BALANCE_NOT_ENOUGH, TOO_MUCH_FUTURES_AVAILABLE refuse it.
// fundkit sends no client id (Gate documents `client_order_id` only in a changelog entry): a lost answer is
// matched in the futures account book. No documented precision: 8.

import { compareDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import { COIN, DECIMAL, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import {
  codeOf,
  CLOCK_SLACK_MS,
  DEFAULT_PRECISION,
  decimalField,
  errorBody,
  failedOutcome,
  modeReadFailure,
  ownRow,
  rivalsOf,
} from './common.mjs';

const LABEL = 'Gate';
const PERMISSION = 'Wallet read-write';
const CODES = Object.freeze({
  READ_ONLY: { state: 'refused', text: 'API key is read-only', permission: PERMISSION },
  FORBIDDEN: {
    state: 'refused',
    text: 'Account has no permission to request operation',
    permission: PERMISSION,
  },
  BALANCE_NOT_ENOUGH: { state: 'refused', text: 'Balance is not enough' },
  FUTURES_BALANCE_NOT_ENOUGH: { state: 'refused', text: 'Futures balance not enough' },
  INSUFFICIENT_AVAILABLE: { state: 'refused', text: 'Balance is not enough' },
  MARGIN_BALANCE_NOT_ENOUGH: { state: 'refused', text: 'Margin balance is not enough' },
  TOO_MUCH_FUTURES_AVAILABLE: { state: 'refused', text: 'Futures balance exceeds max allowed' },
});
const STATUS = Object.freeze({
  SUCCESS: { state: 'done', text: 'SUCCESS: Transfer successful' },
  PENDING: { state: 'pending', text: 'PENDING: Processing' },
  FAIL: { state: 'refused', text: 'FAIL: Transfer failed' },
});
const UNIFIED = Object.freeze({
  single_currency: 'single-currency margin',
  multi_currency: 'cross-currency margin',
  portfolio: 'portfolio margin',
});

export function createGateTransfers(client) {
  const tracked = tracksWireTypes(client);

  async function orderStatus(txId) {
    const row = await client.privateWalletGetOrderStatus({ tx_id: txId });
    const problem = typeProblem(row, 'status', 'string', { tracked });
    const known = !problem && Object.hasOwn(STATUS, row.status) ? STATUS[row.status] : null;
    if (!known) {
      return {
        state: 'unknown',
        exchangeId: txId,
        exchangeText: `Gate transfer status ${problem ?? JSON.stringify(row.status)}`,
      };
    }
    return { state: known.state, exchangeId: txId, exchangeCode: row.status, exchangeText: known.text };
  }

  /**
   * The ids of `rows` (dnw rows of the record's direction and amount, none claimed) that other transfers of
   * that direction and amount rest on, done by their tx_id with no row id kept (`done`): the one row in such a
   * transfer's window; when its window holds none or several, every row from its window's start on. A transfer
   * done by its tx_id keeps no account book row id: its window runs from its journaled time to its done check,
   * widened by CLOCK_SLACK_MS for the clocks of fundkit and Gate.
   */
  function rowsOfDoneByTxId(rows, record, done) {
    const since = Date.parse(record.createdAt);
    const taken = new Set();
    for (const other of done) {
      if (other.outcome?.historyId || other.direction !== record.direction) continue;
      if (compareDecimal(other.amount, record.amount) !== 0) continue;
      const from = Date.parse(other.createdAt) - CLOCK_SLACK_MS;
      const checked = Date.parse(other.outcome?.checkedAt);
      const to = Number.isNaN(checked) ? Infinity : checked + CLOCK_SLACK_MS;
      if (to < since) continue; // its row lies before this transfer was journaled
      const inWindow = rows.filter((row) => row.time * 1000 >= from && row.time * 1000 <= to);
      const its = inWindow.length === 1 ? inWindow : rows.filter((row) => row.time * 1000 >= from);
      for (const row of its) taken.add(String(row.id));
    }
    return taken;
  }

  /**
   * A transfer without a tx_id: the futures account book's dnw rows of this amount after the journaled time.
   * A row another journaled transfer rests on (`claimed`, or the row of a transfer done by its tx_id) is not a
   * candidate; a book row carries no tx_id, so every open transfer of these accounts and amount (pending ones
   * too) may own one (ownRow). A done keeps the row's id (`historyId`).
   */
  async function matchBook(record, { claimed = new Set(), done = [], open = [] } = {}) {
    const since = Date.parse(record.createdAt);
    const rows = rowsOf(
      await client.privateFuturesGetSettleAccountBook({
        settle: 'usdt',
        type: 'dnw',
        from: Math.floor(since / 1000),
        limit: 100,
      }),
      'the Gate futures account book',
    );
    const want = record.direction === 'to_trading' ? 1 : -1;
    const matches = rows.filter((row) => {
      if (row.type !== 'dnw' || typeof row.time !== 'number' || row.time * 1000 < since) return false;
      if (typeProblem(row, 'change', 'string', { tracked })) return false;
      const sign = row.change.startsWith('-') ? -1 : 1;
      const size = row.change.replace(/^[-+]/, '');
      return sign === want && DECIMAL.test(size) && compareDecimal(size, record.amount) === 0;
    });
    const free = matches.filter((entry) => !claimed.has(String(entry.id)));
    const taken = rowsOfDoneByTxId(free, record, done);
    const { row, reason } = ownRow(matches, {
      idOf: (entry) => entry.id,
      timeOf: (entry) => entry.time * 1000,
      record,
      claimed: new Set([...claimed, ...taken]),
      rivals: rivalsOf(record, open),
    });
    if (row) {
      return {
        state: 'done',
        ...(row.id === undefined || row.id === null ? {} : { historyId: String(row.id) }),
        exchangeText: `the Gate futures account book lists it (record ${row.id})`,
      };
    }
    return { state: 'unknown', exchangeText: `the Gate futures account book shows ${reason}` };
  }

  return {
    exchange: 'gate',
    label: LABEL,
    precision: DEFAULT_PRECISION,
    whereToCheck: 'the Gate futures account book and the spot account history (Assets > Transfer records)',
    clientIdFor: () => null,

    async detect() {
      let answer;
      try {
        answer = await client.privateUnifiedGetUnifiedMode();
      } catch (error) {
        throw hold(
          'ACCOUNT_MODE_UNKNOWN',
          `fundkit cannot read the Gate account mode (${modeReadFailure(error, { codeKey: 'label', textKey: 'message' })}). Nothing was moved.`,
        );
      }
      const problem = typeProblem(answer, 'mode', 'string', { tracked });
      if (!problem && answer.mode === 'classic') {
        return { mode: 'classic', modeText: 'classic', deposit: 'spot', trading: 'futures', needed: true };
      }
      if (!problem && Object.hasOwn(UNIFIED, answer.mode)) {
        return {
          mode: answer.mode,
          modeText: UNIFIED[answer.mode],
          deposit: 'spot',
          trading: 'spot (unified)',
          needed: false,
        };
      }
      throw hold(
        'ACCOUNT_MODE_UNKNOWN',
        `the Gate account mode is ${problem ?? JSON.stringify(answer.mode)}, not one fundkit knows. Nothing was moved.`,
      );
    },

    route(context, direction) {
      return direction === 'to_trading' ? { from: 'spot', to: 'futures' } : { from: 'futures', to: 'spot' };
    },

    async depositAvailable() {
      const rows = rowsOf(
        await client.privateSpotGetAccounts({ currency: COIN }),
        'the Gate spot accounts',
      ).filter((row) => row.currency === COIN);
      if (rows.length !== 1) {
        throw hold(
          'TRANSFER_AVAILABLE_UNREADABLE',
          `Gate lists ${rows.length} USDT spot accounts. Nothing was moved.`,
        );
      }
      return {
        amount: decimalField(rows[0], 'available', 'Gate spot USDT available', { tracked }),
        field: 'spot available',
      };
    },

    async tradingTransferable() {
      const account = await client.privateFuturesGetSettleAccounts({ settle: 'usdt' });
      return {
        amount: decimalField(account, 'available', 'Gate /futures/usdt/accounts available', { tracked }),
        field: '/futures/usdt/accounts available',
      };
    },

    async send(record) {
      let answer;
      try {
        answer = await client.privateWalletPostTransfers({
          currency: COIN,
          from: record.from,
          to: record.to,
          amount: record.amount,
          settle: 'usdt',
        });
      } catch (error) {
        return failedOutcome(LABEL, codeOf(errorBody(error), 'label'), CODES, error);
      }
      const problem = typeProblem(answer, 'tx_id', 'integer', { tracked });
      if (problem) return { state: 'unknown', exchangeText: `the Gate answer's tx_id is ${problem}` };
      const txId = String(answer.tx_id);
      try {
        return await orderStatus(txId);
      } catch {
        return {
          state: 'unknown',
          exchangeId: txId,
          exchangeText: 'Gate accepted the transfer; its status could not be read now',
        };
      }
    },

    resolve(record, others) {
      const txId = record.outcome?.exchangeId;
      return txId ? orderStatus(txId) : matchBook(record, others);
    },
  };
}
