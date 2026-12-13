// KuCoin transfers: in the Classic account between the Funding account (MAIN) and the Futures account
// (CONTRACT); in the unified account between FUNDING and UNIFIED (spec Phase B, decision 2).
//
// Sources (read 2026-12-11):
// - https://www.kucoin.com/docs-new/v2/rest/ua/get-account-mode: GET /api/ua/v2/account/mode,
//   data.selfAccountMode "CLASSIC" / "UNIFIED".
// - https://www.kucoin.com/docs-new/v2/rest/ua/transfer-quota: GET /api/ua/v2/account/transfer-quota
//   (accountType FUNDING / UNIFIED, currency): data.transferable.
// - https://www.kucoin.com/docs-new/v2/rest/ua/flex-transfer: POST /api/ua/v2/account/transfer {clientOid,
//   transferType INTERNAL, currency, amount, fromAccountType, toAccountType}, api-permission FlexTransfers;
//   answer data {orderId, clientOid}.
// - https://www.kucoin.com/docs-new/v2/rest/ua/account-ledger: GET /api/ua/v2/account/ledger (accountType,
//   businessType TRANSFER, currency, direction IN/OUT, startAt, endAt): items {amount, direction, ts}.
// - KuCoin's API specification https://github.com/Kucoin/kucoin-universal-sdk/tree/main/spec/rest/api:
//   POST /api/v3/accounts/universal-transfer (FlexTransfers) {clientOid, type INTERNAL, currency, amount
//   ("a positive integer multiple of the currency precision"), fromAccountType, toAccountType: MAIN "Funding
//   account", TRADE "Spot account", CONTRACT "Futures account"}; GET /api/v1/accounts (type main, trade)
//   `available`; GET
//   /api/v1/account-overview (Futures) `maxWithdrawAmount` (type number: "Maximum amount that can be
//   withdrawn/transferred", read from its wire text, decision 4); GET /api/v1/accounts/ledgers (bizType
//   TRANSFER, direction in/out): items {amount, accountType, direction, createdAt}.
// - https://www.kucoin.com/docs-new/error-code/spot: 400007 "Access Denied" (the API key lacks the
//   permission), 200004 "Balance insufficient".
// - GET /api/v3/deposit-addresses `to`: the account a deposit address credits, documented "main" or "trade";
//   observed live (2026-12-13, Classic) per chain: CONTRACT on arbitrum, TRADE on bsc. In a Classic account
//   the automatic transfer after a top-up moves from that account (MAIN or TRADE), and exchange_transfer's
//   `from: "spot"` moves from TRADE.
// KuCoin documents no lookup by clientOid: a transfer is confirmed by its ledger record (direction, amount,
// after the journaled time) on its spot-side account (MAIN or TRADE). No documented transfer precision: 8.

import { compareDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import { COIN, DECIMAL, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import {
  codeOf,
  DEFAULT_PRECISION,
  decimalField,
  errorBody,
  exactWireDecimal,
  failedOutcome,
  modeReadFailure,
  ownRow,
  rivalsOf,
} from './common.mjs';
import { uaRequest } from './kucoin-ua.mjs';

const LABEL = 'KuCoin';
const PERMISSION = 'Universal/Flex Transfer';
/** The Classic accounts a transfer to CONTRACT may come from, with their GET /api/v1/accounts `type`. */
const CLASSIC_SOURCES = Object.freeze({ MAIN: 'main', TRADE: 'trade' });
const SOURCE_NAMES = Object.freeze({ MAIN: 'Funding', TRADE: 'Spot' });
const CODES = Object.freeze({
  400007: { state: 'refused', text: 'Access Denied', permission: PERMISSION },
  200004: { state: 'refused', text: 'Balance insufficient' },
});

/** The KuCoin account mode from GET /api/ua/v2/account/mode: 'classic' or 'uta' (a hold otherwise). */
export async function kucoinMode(client) {
  let answer;
  try {
    answer = await uaRequest(client, 'GET', 'account/mode');
  } catch (error) {
    throw hold(
      'ACCOUNT_MODE_UNKNOWN',
      `fundkit cannot read the KuCoin account mode (${modeReadFailure(error)}). Nothing was moved.`,
      { readError: error },
    );
  }
  const tracked = tracksWireTypes(client);
  const data = answer?.code === '200000' ? answer.data : null;
  const problem = data ? typeProblem(data, 'selfAccountMode', 'string', { tracked }) : 'not in the answer';
  if (!problem && data.selfAccountMode === 'CLASSIC') return 'classic';
  if (!problem && data.selfAccountMode === 'UNIFIED') return 'uta';
  throw hold(
    'ACCOUNT_MODE_UNKNOWN',
    `the KuCoin selfAccountMode is ${problem ?? JSON.stringify(data.selfAccountMode)}, not CLASSIC or UNIFIED. Nothing was moved.`,
  );
}

/** A ledger time in milliseconds: KuCoin's v1 `createdAt` (ms), the v2 `ts` (ns as sent, or ms). */
function millis(value) {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^\d+$/.test(text)) return undefined;
  return text.length > 15 ? Number(text.slice(0, text.length - 6)) : Number(text);
}

export function createKucoinTransfers(client) {
  const tracked = tracksWireTypes(client);

  function dataOf(answer, what) {
    if (answer?.code !== '200000') {
      throw hold('BAD_RESPONSE', `KuCoin ${what} answered code ${JSON.stringify(answer?.code ?? null)}`);
    }
    return answer.data;
  }

  /**
   * The record's ledger entry on the deposit account: direction, amount and time after the journaled time;
   * a row another journaled transfer rests on (`claimed`) is not a candidate, and a ledger row carries no
   * transfer's id, so every open transfer of these accounts and amount may own one (ownRow). A done keeps the
   * row's id (`historyId`), so that row is never a candidate for another transfer.
   */
  async function matchLedger(record, exchangeId, { claimed = new Set(), open = [] } = {}) {
    const since = Date.parse(record.createdAt);
    const out = record.direction === 'to_trading';
    // The ledger account of a Classic transfer: its spot-side account (MAIN, or TRADE for a move from Spot).
    const spotSide = record.mode === 'uta' ? 'FUNDING' : out ? record.from : record.to;
    let items;
    if (record.mode === 'uta') {
      const data = dataOf(
        await uaRequest(client, 'GET', 'account/ledger', {
          accountType: 'FUNDING',
          businessType: 'TRANSFER',
          currency: COIN,
          direction: out ? 'OUT' : 'IN',
          startAt: since,
          endAt: Date.now() + 60_000,
          pageSize: 100,
        }),
        'ledger',
      );
      items = rowsOf(data?.items, 'the KuCoin unified ledger items').map((row) => ({
        row,
        time: millis(row.ts),
      }));
    } else {
      const data = dataOf(
        await client.privateGetAccountsLedgers({
          currency: COIN,
          direction: out ? 'out' : 'in',
          bizType: 'TRANSFER',
          startAt: since,
          endAt: Date.now() + 60_000,
          pageSize: 500,
        }),
        'ledgers',
      );
      items = rowsOf(data?.items, 'the KuCoin ledger items')
        .filter((row) => row.accountType === spotSide)
        .map((row) => ({ row, time: millis(row.createdAt) }));
    }
    // Each entry keeps the row as ccxt parsed it, so its recorded wire types still apply.
    const matches = items.filter(
      ({ row, time }) =>
        row.currency === COIN &&
        String(row.direction).toLowerCase() === (out ? 'out' : 'in') &&
        time !== undefined &&
        time >= since &&
        !typeProblem(row, 'amount', 'string', { tracked }) &&
        DECIMAL.test(row.amount) &&
        compareDecimal(row.amount, record.amount) === 0,
    );
    const { row: entry, reason } = ownRow(matches, {
      idOf: (item) => item.row.id,
      timeOf: (item) => item.time,
      record,
      claimed,
      rivals: rivalsOf(record, open),
    });
    const row = entry?.row;
    const id = exchangeId ? { exchangeId } : {};
    if (row) {
      return {
        state: 'done',
        ...id,
        ...(row.id === undefined || row.id === null ? {} : { historyId: String(row.id) }),
        exchangeText: `the KuCoin ${record.from} ledger lists it (${row.id})`,
      };
    }
    return {
      state: 'unknown',
      ...id,
      exchangeText: `${exchangeId ? `KuCoin accepted the transfer (orderId ${exchangeId}); ` : ''}the KuCoin ${spotSide} ledger shows ${reason}`,
    };
  }

  return {
    exchange: 'kucoin',
    label: LABEL,
    precision: DEFAULT_PRECISION,
    whereToCheck: 'the KuCoin funding account history (Assets > History > Transfer)',
    clientIdFor: (transferId) => transferId.slice(3),

    async detect() {
      const mode = await kucoinMode(client);
      return mode === 'uta'
        ? { mode, modeText: 'unified account', deposit: 'FUNDING', trading: 'UNIFIED', needed: true }
        : { mode, modeText: 'Classic', deposit: 'MAIN', trading: 'CONTRACT', needed: true };
    },

    /**
     * `source`: the Classic account the USDT comes from (MAIN or TRADE, upper case): the account a deposit was
     * credited to, or TRADE for exchange_transfer's `from: "spot"`; undefined: the deposit account (MAIN).
     */
    route(context, direction, source = undefined) {
      let deposit = context.deposit;
      if (source !== undefined) {
        if (context.mode !== 'classic' || direction !== 'to_trading') {
          throw hold(
            'TRANSFER_SOURCE_UNSUPPORTED',
            `fundkit moves USDT from the KuCoin ${source} account only to the Futures account of a Classic ` +
              `account; this is the ${context.modeText} account. Nothing was moved.`,
          );
        }
        if (!Object.hasOwn(CLASSIC_SOURCES, source)) {
          throw hold(
            'TRANSFER_SOURCE_UNKNOWN',
            `the KuCoin account ${JSON.stringify(source)} is not MAIN or TRADE, so fundkit does not guess. Nothing was moved.`,
          );
        }
        deposit = source;
      }
      return direction === 'to_trading'
        ? { from: deposit, to: context.trading }
        : { from: context.trading, to: deposit };
    },

    /** The Spot account exchange_balances also reports: TRADE in a Classic account, none in a unified one. */
    spotAccount(context) {
      return context.mode === 'classic' ? 'TRADE' : null;
    },

    async depositAvailable(context, account = context.deposit) {
      if (context.mode === 'uta') {
        const data = dataOf(
          await uaRequest(client, 'GET', 'account/transfer-quota', {
            accountType: 'FUNDING',
            currency: COIN,
          }),
          'transfer quota',
        );
        return {
          amount: decimalField(data, 'transferable', 'KuCoin FUNDING transfer-quota transferable', {
            tracked,
          }),
          field: 'FUNDING transfer-quota transferable',
        };
      }
      if (!Object.hasOwn(CLASSIC_SOURCES, account)) {
        throw hold(
          'TRANSFER_SOURCE_UNKNOWN',
          `the KuCoin account ${JSON.stringify(account)} is not MAIN or TRADE. Nothing was moved.`,
        );
      }
      const type = CLASSIC_SOURCES[account];
      const name = SOURCE_NAMES[account];
      const rows = rowsOf(
        dataOf(await client.privateGetAccounts({ currency: COIN, type }), 'accounts'),
        'the KuCoin accounts',
      ).filter((row) => row.currency === COIN && row.type === type);
      if (rows.length !== 1) {
        throw hold(
          'TRANSFER_AVAILABLE_UNREADABLE',
          `KuCoin lists ${rows.length} USDT ${name} accounts. Nothing was moved.`,
        );
      }
      return {
        amount: decimalField(rows[0], 'available', `KuCoin ${name} account available`, { tracked }),
        field: `${name} account available`,
      };
    },

    async tradingTransferable(context) {
      if (context.mode === 'uta') {
        const data = dataOf(
          await uaRequest(client, 'GET', 'account/transfer-quota', {
            accountType: 'UNIFIED',
            currency: COIN,
          }),
          'transfer quota',
        );
        return {
          amount: decimalField(data, 'transferable', 'KuCoin UNIFIED transfer-quota transferable', {
            tracked,
          }),
          field: 'UNIFIED transfer-quota transferable',
        };
      }
      const data = dataOf(
        await client.futuresPrivateGetAccountOverview({ currency: COIN }),
        'futures account overview',
      );
      return {
        amount: exactWireDecimal(
          data,
          'maxWithdrawAmount',
          'KuCoin futures account-overview maxWithdrawAmount',
        ),
        field: 'account-overview maxWithdrawAmount',
      };
    },

    async send(record, context, others) {
      let data;
      try {
        const answer =
          record.mode === 'uta'
            ? await uaRequest(client, 'POST', 'account/transfer', {
                clientOid: record.clientId,
                transferType: 'INTERNAL',
                currency: COIN,
                amount: record.amount,
                fromAccountType: record.from,
                toAccountType: record.to,
              })
            : await client.privatePostAccountsUniversalTransfer({
                clientOid: record.clientId,
                type: 'INTERNAL',
                currency: COIN,
                amount: record.amount,
                fromAccountType: record.from,
                toAccountType: record.to,
              });
        data = dataOf(answer, 'transfer');
      } catch (error) {
        if (error?.code === 'BAD_RESPONSE') return { state: 'unknown', exchangeText: error.message };
        return failedOutcome(LABEL, codeOf(errorBody(error), 'code'), CODES, error);
      }
      const orderId = typeof data?.orderId === 'string' ? data.orderId : undefined;
      try {
        return await matchLedger(record, orderId, others);
      } catch {
        return {
          state: 'unknown',
          ...(orderId ? { exchangeId: orderId } : {}),
          exchangeText: 'KuCoin accepted the transfer; its ledger could not be read now',
        };
      }
    },

    resolve(record, others) {
      return matchLedger(record, record.outcome?.exchangeId, others);
    },
  };
}
