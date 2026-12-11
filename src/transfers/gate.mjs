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
// - POST /wallet/transfers {currency, from, to, amount, settle}: TransactionId {tx_id}.
// - GET /wallet/transfers?tx_id= (APIv4 changelog v4.106.113, 2026-08-03: "Add GET /wallet/transfers (getTransfer)
//   to retrieve the current user's trading account transfer details by tx_id"; its model AccountTransferDetail in
//   Gate's SDK gate-api 7.2.184 (npm, 2026-11-19): tx_id (string), status "pending" | "success" | "fail", currency,
//   amount, from_account, to_account, settle). fundkit does not use GET /wallet/order_status: it is the
//   "Main-Sub Account Transfer Status Query" (changelog v4.106.10: "clarify it's for querying master-sub account
//   transfer status"), and live it answered ORDER_NOT_EXISTS "Order not exists" for spot <-> futures transfers
//   that had moved (owner's check, 2026-12-11).
// - GET /futures/usdt/account_book?type=dnw: rows {time (float, seconds), change (string), type, id}; dnw is
//   "Deposit and withdrawal", a transfer into or out of the futures account. The APIv4 FAQ "How to retrieve
//   POST /wallet/transfers history?" names it for transfers to and from the perpetual contract account: it is the
//   evidence when the lookup by tx_id gives no documented answer, and for a transfer without a tx_id.
// - Error labels: READ_ONLY "API key is read-only", FORBIDDEN "Account has no permission to request operation"
//   (the key's Wallet read-write permission); BALANCE_NOT_ENOUGH, FUTURES_BALANCE_NOT_ENOUGH,
//   INSUFFICIENT_AVAILABLE, MARGIN_BALANCE_NOT_ENOUGH, TOO_MUCH_FUTURES_AVAILABLE refuse it.
// fundkit sends no client id (Gate documents `client_order_id` only in a changelog entry): a lost answer is
// matched in the futures account book. No documented precision: 8. A failed lookup's text names Gate's own
// label and message; it may quote a credential, so run.mjs (safely) redacts the session's secrets from it.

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
/** AccountTransferDetail.status of GET /wallet/transfers?tx_id= (gate-api 7.2.184). */
const STATUS = Object.freeze({
  success: { state: 'done', text: 'success: Gate lists the transfer as successful' },
  pending: { state: 'pending', text: 'pending: Gate lists the transfer as processing' },
  fail: { state: 'refused', text: 'fail: Gate lists the transfer as failed' },
});
/** Gate's label and message of a failed call ("code ORDER_NOT_EXISTS: Order not exists"). */
const lookupFailure = (error) => modeReadFailure(error, { codeKey: 'label', textKey: 'message' });
const UNIFIED = Object.freeze({
  single_currency: 'single-currency margin',
  multi_currency: 'cross-currency margin',
  portfolio: 'portfolio margin',
});

export function createGateTransfers(client) {
  const tracked = tracksWireTypes(client);

  /**
   * GET /wallet/transfers?tx_id=: Gate's own answer for the transfer, or null with `why` when it gives no
   * documented one (a failed call, a tx_id or status of another form or value).
   */
  async function transferDetail(txId) {
    let row;
    try {
      row = await client.privateWalletGetTransfers({ tx_id: txId });
    } catch (error) {
      return { answer: null, why: `the Gate lookup by tx_id failed (${lookupFailure(error)})` };
    }
    const idProblem = typeProblem(row, 'tx_id', 'string', { tracked });
    if (idProblem || row.tx_id !== txId) {
      const seen = idProblem ?? JSON.stringify(row.tx_id);
      return { answer: null, why: `the Gate lookup by tx_id answered for tx_id ${seen}` };
    }
    const problem = typeProblem(row, 'status', 'string', { tracked });
    const known = !problem && Object.hasOwn(STATUS, row.status) ? STATUS[row.status] : null;
    if (!known) {
      return {
        answer: null,
        why: `the Gate lookup by tx_id answered the status ${problem ?? JSON.stringify(row.status)}`,
      };
    }
    return {
      answer: { state: known.state, exchangeId: txId, exchangeCode: row.status, exchangeText: known.text },
    };
  }

  /**
   * A transfer Gate accepted with `tx_id`: Gate's documented answer by tx_id; otherwise the futures account book
   * (matchBook, under the same claimed-row and rival rules as a transfer without a tx_id). Never refused without
   * Gate's documented "fail".
   */
  async function resolveByTxId(record, others) {
    const txId = record.outcome.exchangeId;
    const { answer, why } = await transferDetail(txId);
    if (answer) return answer;
    const book = await matchBook(record, others);
    if (book.state === 'done') return { ...book, exchangeId: txId };
    return { state: 'unknown', exchangeId: txId, exchangeText: `${why}; ${book.exchangeText}` };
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

    async send(record, context, others) {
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
        return await resolveByTxId({ ...record, outcome: { exchangeId: txId } }, others);
      } catch (error) {
        return {
          state: 'unknown',
          exchangeId: txId,
          exchangeText: `Gate accepted the transfer; its status could not be read now (${lookupFailure(error)})`,
        };
      }
    },

    resolve(record, others) {
      return record.outcome?.exchangeId ? resolveByTxId(record, others) : matchBook(record, others);
    },
  };
}
