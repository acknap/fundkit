// OKX transfers between the funding account (6) and the trading account (18), in every account mode
// (`acctLv`) (spec Phase B, decision 2).
//
// Source (read 2026-12-11): https://www.okx.com/docs-v5/en/
// - "Get account configuration" GET /api/v5/account/config: acctLv (String) "1: Spot mode, 2: Futures mode,
//   3: Multi-currency margin, 4: Portfolio margin".
// - "Get balance" (funding) GET /api/v5/asset/balances: availBal; "Only asset information of a currency with a
//   balance greater than 0 will be returned".
// - "Get maximum withdrawals" GET /api/v5/account/max-withdrawal: maxWd, "the maximum transferable amount from
//   trading account to funding account".
// - "Funds transfer" POST /api/v5/asset/transfer {ccy, amt, from, to, type 0, clientId (up to 32 case-sensitive
//   alphanumerics)}: "Only API keys with Transfer privilege can call this endpoint" (the key's Trade permission);
//   "The success or failure of the request does not necessarily reflect the actual transfer result. Recommend
//   checking the transfer status by calling Get funds transfer state".
// - "Get funds transfer state" GET /api/v5/asset/transfer-state (transId or clientId; last 2 weeks): state
//   success, pending, failed.
// - Error codes: 50120 "This API key doesn't have permission to use this function"; 58350 "Insufficient
//   balance."; 58116 "Transfer exceeds the available amount."; 58101, 58103, 58110, 58111, 58112, 58113, 58117,
//   58120, 58121, 58123, 58131, 58132 refuse the transfer; 58124 "Your transfer is being processed".
//   No documented precision: 8.

import { hold } from '../errors.mjs';
import { COIN, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import { codeOf, DEFAULT_PRECISION, decimalField, errorBody, failedOutcome } from './common.mjs';

const LABEL = 'OKX';
const REFUSALS = {
  58101: 'Transfer suspended',
  58103: 'This account transfer function is temporarily unavailable.',
  58110: 'Transfers are suspended due to market risk control.',
  58111: 'Fund transfers are unavailable while perpetual contracts are charging funding fees.',
  58112: 'Transfer failed. Contact customer support for assistance',
  58113: 'Unable to transfer this crypto',
  58116: 'Transfer exceeds the available amount.',
  58117: 'Transfer failed. Resolve any negative assets before transferring again',
  58120: 'Transfers are currently unavailable. Try again later',
  58121: 'This transfer will result in a high-risk level of your position.',
  58123: 'The From parameter cannot be the same as the To parameter.',
  58131: "For compliance, we're unable to provide services to unverified users.",
  58132: "For compliance, we're unable to provide services to users with Basic verification (Level 1).",
  58350: 'Insufficient balance.',
};
const CODES = Object.freeze({
  ...Object.fromEntries(Object.entries(REFUSALS).map(([code, text]) => [code, { state: 'refused', text }])),
  50120: {
    state: 'refused',
    text: "This API key doesn't have permission to use this function",
    permission: 'Trade',
  },
  58124: { state: 'pending', text: 'Your transfer is being processed' },
});
const STATES = Object.freeze({
  success: { state: 'done', text: 'success' },
  pending: { state: 'pending', text: 'pending' },
  failed: { state: 'refused', text: 'failed: OKX reports the transfer failed' },
});
const LEVELS = Object.freeze({ 1: 'Spot', 2: 'Futures', 3: 'Multi-currency margin', 4: 'Portfolio margin' });

export function createOkxTransfers(client) {
  const tracked = tracksWireTypes(client);

  /** The `data` rows of an OKX answer with code "0". */
  function dataOf(answer, what) {
    if (answer?.code !== '0') {
      throw hold('BAD_RESPONSE', `OKX ${what} answered code ${JSON.stringify(answer?.code ?? null)}`);
    }
    return rowsOf(answer.data, `the OKX ${what} data`);
  }

  /** The transfer-state of this record's clientId. */
  async function state(record, transId) {
    const rows = dataOf(
      await client.privateGetAssetTransferState({ clientId: record.clientId, type: '0' }),
      'transfer state',
    ).filter((row) => row.clientId === record.clientId);
    if (rows.length !== 1) {
      return {
        state: 'unknown',
        ...(transId ? { exchangeId: transId } : {}),
        exchangeText:
          rows.length === 0
            ? 'OKX lists no transfer state for this clientId yet'
            : 'OKX lists this clientId more than once',
      };
    }
    const [row] = rows;
    const exchangeId = typeof row.transId === 'string' ? row.transId : transId;
    const problem = typeProblem(row, 'state', 'string', { tracked });
    const known = !problem && Object.hasOwn(STATES, row.state) ? STATES[row.state] : null;
    if (!known) {
      return {
        state: 'unknown',
        exchangeId,
        exchangeText: `OKX transfer state ${problem ?? JSON.stringify(row.state)}`,
      };
    }
    return { state: known.state, exchangeId, exchangeCode: row.state, exchangeText: known.text };
  }

  return {
    exchange: 'okx',
    label: LABEL,
    precision: DEFAULT_PRECISION,
    whereToCheck: 'the OKX funding account bills (Assets > Bills) or GET /api/v5/asset/transfer-state',
    clientIdFor: (transferId) => transferId.slice(3),

    async detect() {
      let rows;
      try {
        rows = dataOf(await client.privateGetAccountConfig(), 'account configuration');
      } catch (error) {
        throw hold(
          'ACCOUNT_MODE_UNKNOWN',
          `fundkit cannot read the OKX account mode (${error?.code === 'BAD_RESPONSE' ? error.message : (errorBody(error)?.msg ?? error?.name ?? 'error')}). Nothing was moved.`,
        );
      }
      const row = rows.length === 1 ? rows[0] : null;
      const problem = row ? typeProblem(row, 'acctLv', 'string', { tracked }) : 'not one configuration row';
      if (problem || !Object.hasOwn(LEVELS, row.acctLv)) {
        throw hold(
          'ACCOUNT_MODE_UNKNOWN',
          `the OKX acctLv is ${problem ?? JSON.stringify(row.acctLv)}, not one fundkit knows. Nothing was moved.`,
        );
      }
      return {
        mode: `acctLv-${row.acctLv}`,
        modeText: LEVELS[row.acctLv],
        deposit: '6',
        trading: '18',
        needed: true,
      };
    },

    route(context, direction) {
      return direction === 'to_trading' ? { from: '6', to: '18' } : { from: '18', to: '6' };
    },

    async depositAvailable() {
      const rows = dataOf(await client.privateGetAssetBalances({ ccy: COIN }), 'funding balance').filter(
        (row) => row.ccy === COIN,
      );
      if (rows.length > 1) throw hold('AMBIGUOUS_ROWS', 'the OKX funding balance lists USDT more than once');
      if (rows.length === 0) return { amount: '0', field: 'funding balance (no USDT listed)' };
      return {
        amount: decimalField(rows[0], 'availBal', 'OKX funding availBal', { tracked }),
        field: 'funding availBal',
      };
    },

    async tradingTransferable() {
      const rows = dataOf(
        await client.privateGetAccountMaxWithdrawal({ ccy: COIN }),
        'maximum withdrawals',
      ).filter((row) => row.ccy === COIN);
      if (rows.length !== 1) {
        throw hold('TRANSFER_AVAILABLE_UNREADABLE', 'OKX lists no single USDT maxWd. Nothing was moved.');
      }
      return {
        amount: decimalField(rows[0], 'maxWd', 'OKX max-withdrawal maxWd', { tracked }),
        field: 'max-withdrawal maxWd',
      };
    },

    async send(record) {
      let rows;
      try {
        rows = dataOf(
          await client.privatePostAssetTransfer({
            ccy: COIN,
            amt: record.amount,
            from: record.from,
            to: record.to,
            type: '0',
            clientId: record.clientId,
          }),
          'transfer',
        );
      } catch (error) {
        if (error?.code === 'BAD_RESPONSE') return { state: 'unknown', exchangeText: error.message };
        return failedOutcome(LABEL, codeOf(errorBody(error), 'code'), CODES, error);
      }
      const transId = typeof rows[0]?.transId === 'string' ? rows[0].transId : undefined;
      // "The success or failure of the request does not necessarily reflect the actual transfer result."
      try {
        return await state(record, transId);
      } catch {
        return {
          state: 'unknown',
          ...(transId ? { exchangeId: transId } : {}),
          exchangeText: 'OKX accepted the request; its transfer state could not be read now',
        };
      }
    },

    resolve(record) {
      return state(record, record.outcome?.exchangeId);
    },
  };
}
