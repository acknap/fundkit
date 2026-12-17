// Aster transfers between the spot account (the deposit account) and the perpetual account (the trading account)
// (spec "Hyperliquid and Aster in fundkit" v2, decisions 20 and 21). Every request is signed by the signer
// with the Aster API wallet key (src/venues/aster-api.mjs).
//
// Sources (read 2026-12-13; src/aster.mjs): GET /fapi/v3/balance answers [{asset, balance, availableBalance,
// maxWithdrawAmount, ...}] (decimal strings); the transferable USDT of the perpetual account is its maxWithdrawAmount.
// GET /api/v3/account (sapi) answers {balances: [{asset, free, locked}]}; the deposit account's figure is USDT `free`.
// POST /fapi/v3/asset/wallet/transfer {amount, asset, clientTranId, kindType SPOT_FUTURE | FUTURE_SPOT} answers
// {tranId, status: "SUCCESS"}; Aster documents no lookup of a transfer, so a transfer without that answer is unknown
// and stays unknown.

import { hold } from '../errors.mjs';
import { asterApi, BEFORE_DEPOSIT_CODE, PERMISSION_CODES, REFUSAL_CODES } from '../venues/aster-api.mjs';
import { COIN, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import { codeOf, decimalField, DEFAULT_PRECISION, errorBody } from './common.mjs';

const LABEL = 'Aster';
const WHERE = 'the Aster transfer history (Assets > Transfer history), between Spot and Perpetual';

/** The code Aster answered a failed request with ("-1000"), or null (no answer with a code, or nothing was sent). */
export function asterCode(error) {
  return error?.beforeSend ? null : codeOf(errorBody(error), 'code');
}

/** The outcome of a failed Aster call: a documented code is refused, anything else unknown (decision 21). */
export function asterFailure(error, { permission = 'the API wallet needs trading permission' } = {}) {
  if (error?.beforeSend) {
    return { state: 'refused', error: error.code, exchangeCode: 'signer', exchangeText: error.message };
  }
  const body = errorBody(error);
  const code = codeOf(body, 'code');
  const status = Number.isInteger(error?.httpStatus) ? error.httpStatus : null;
  if (code !== null && Object.hasOwn(REFUSAL_CODES, code) && !(status !== null && status >= 500)) {
    return {
      state: 'refused',
      exchangeCode: code,
      exchangeText: `${REFUSAL_CODES[code]}${typeof body?.msg === 'string' ? ` (${body.msg})` : ''}`,
      ...(PERMISSION_CODES.includes(code) ? { error: 'TRANSFER_PERMISSION_MISSING', permission } : {}),
    };
  }
  return {
    state: 'unknown',
    ...(code === null ? {} : { exchangeCode: code }),
    exchangeText:
      code === null
        ? `no documented answer from Aster (${status === null ? (error?.name ?? 'error') : `HTTP ${status}`})`
        : `Aster answered the code ${code}, which fundkit does not take as a refusal`,
  };
}

export function createAsterTransfers(client, { wallet } = {}) {
  const tracked = tracksWireTypes(client);
  const api = asterApi(client, wallet);

  /** Decision 20: a balance read; Aster's answer -5050 (no deposit yet) is an unreadable balance that says so. */
  async function readBalance(path) {
    try {
      return await api.request('GET', path);
    } catch (error) {
      if (asterCode(error) !== BEFORE_DEPOSIT_CODE) throw error;
      throw hold(
        'BALANCE_UNREADABLE',
        'Aster gives no balance for this account before its first deposit (code -5050, "This function can only be ' +
          'used after deposit"), so this balance is unreadable until a first deposit is credited. Nothing was moved.',
      );
    }
  }

  return {
    exchange: 'aster',
    label: LABEL,
    coin: 'USDT',
    precision: DEFAULT_PRECISION,
    whereToCheck: WHERE,
    /** Decision 21: the clientTranId is the transfer id's 32 hex digits. */
    clientIdFor: (transferId) => transferId.slice(3),

    async detect() {
      return {
        mode: 'aster',
        modeText: 'spot and perpetual accounts',
        deposit: 'spot',
        trading: 'perp',
        needed: true,
      };
    },

    route(context, direction) {
      return direction === 'to_trading' ? { from: 'spot', to: 'perp' } : { from: 'perp', to: 'spot' };
    },

    /** Decision 20: the spot account's USDT `free` (GET /api/v3/account). An absent USDT row is zero. */
    async depositAvailable() {
      const account = await readBalance('/api/v3/account');
      const rows = rowsOf(account?.balances, 'the Aster spot balances').filter((row) => row?.asset === COIN);
      if (rows.length > 1) {
        throw hold(
          'TRANSFER_AVAILABLE_UNREADABLE',
          'Aster lists more than one USDT spot balance. Nothing was moved.',
        );
      }
      return {
        amount: decimalField(rows[0], 'free', 'Aster spot USDT free', { tracked, blankZero: true }),
        field: 'spot USDT free',
      };
    },

    /** Decision 20: the perpetual account's USDT maxWithdrawAmount (GET /fapi/v3/balance). */
    async tradingTransferable() {
      const rows = rowsOf(await readBalance('/fapi/v3/balance'), 'the Aster perpetual balances').filter(
        (row) => row?.asset === COIN,
      );
      if (rows.length > 1) {
        throw hold(
          'TRANSFER_AVAILABLE_UNREADABLE',
          'Aster lists more than one USDT perpetual balance. Nothing was moved.',
        );
      }
      return {
        amount: decimalField(rows[0], 'maxWithdrawAmount', 'Aster perpetual USDT maxWithdrawAmount', {
          tracked,
          blankZero: true,
        }),
        field: 'perpetual USDT maxWithdrawAmount',
      };
    },

    /** Decision 21: the one transfer call; SUCCESS is done, a documented code refused, anything else unknown. */
    async send(record) {
      let answer;
      try {
        answer = await api.request('POST', '/fapi/v3/asset/wallet/transfer', {
          amount: record.amount,
          asset: COIN,
          clientTranId: record.clientId,
          kindType: record.direction === 'to_trading' ? 'SPOT_FUTURE' : 'FUTURE_SPOT',
        });
      } catch (error) {
        return asterFailure(error);
      }
      const problem = typeProblem(answer, 'status', 'string', { tracked });
      if (!problem && answer.status === 'SUCCESS') {
        const id = answer.tranId;
        return {
          state: 'done',
          exchangeCode: 'SUCCESS',
          ...(Number.isSafeInteger(id) || typeof id === 'string' ? { exchangeId: String(id) } : {}),
        };
      }
      return {
        state: 'unknown',
        exchangeText: `Aster answered the transfer with status ${problem ?? JSON.stringify(answer.status)}, not SUCCESS`,
      };
    },

    /** Decision 21: Aster documents no lookup of a transfer, so an unknown transfer stays unknown. */
    async resolve() {
      return {
        state: 'unknown',
        exchangeText: `Aster documents no lookup of a transfer; check ${WHERE} for its clientTranId`,
      };
    },
  };
}
