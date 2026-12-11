// Bitget transfers: in the Classic account between spot and USDT-M futures (v2); in the unified trading
// account (UTA) between spot (the funding account) and the unified account (v3, allowBorrow=no) (spec Phase B,
// decision 2).
//
// Sources (read 2026-12-11):
// - https://www.bitget.com/docs/catalog/account/account-settings: GET /api/v3/account/settings `accountMode`
//   "unified", "hybrid", "upgrading", "switching" (UTA mgt. (read)).
// - https://www.bitget.com/docs/uta/error-code/restapi: 25245 "The account is not the unified account mode" (a
//   Classic account; neither this page nor the Classic one lists a code for the msg "You are in Classic
//   Account mode, and the Unified Account API is not supported at this time", which a real Classic account
//   sent in the owner's live check, so that msg is recognised verbatim), 25202 "Insufficient balance", 25011, 43117 "Exceeded Max. transferable quantity",
//   25620 "permission denied", 49311 "The current account has no permission to call this API", 25212
//   "Duplicate clientOid".
// - https://www.bitget.com/docs/catalog/account/deposit-withdrawal: POST /api/v3/account/transfer {fromType,
//   toType (spot, uta, ...), amount, coin, allowBorrow (yes/no), clientOid}, UTA mgt. (read & write); GET
//   /api/v3/account/sub-transfer-record ("If [subUid is] not provided, transfer records of the main account"):
//   list[] {transferId, clientOid, amount, status Successful / Failed / Processing}.
// - https://www.bitget.com/docs/catalog/account/assets-balance: GET /api/v3/account/funding-assets (only coins
//   that hold assets) `available`; GET /api/v3/account/max-transferable `maxTransfer`.
// - Classic: https://www.bitget.com/api-doc/spot/account/Wallet-Transfer POST /api/v2/spot/wallet/transfer
//   {fromType, toType, amount, coin, clientOid}; https://www.bitget.com/api-doc/spot/account/Get-Account-TransferRecords
//   GET /api/v2/spot/account/transferRecords (status Successful, Failed, Processing; clientOid); GET
//   /api/v2/spot/account/assets `available`; GET /api/v2/mix/account/account `maxTransferOut`;
//   https://www.bitget.com/docs/classic/error-code/restapi: 40014 "Incorrect permissions", 40025, 43012
//   "Insufficient balance", 43117, 43129, 43136, 50052, 50059 refusals; 40909 "Transfer processing", 43137
//   "Transfer in progress"; 43118 "clientOrderId duplicate" is not a refusal. No documented precision: 8.

import { hold } from '../errors.mjs';
import { COIN, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import {
  codeOf,
  DEFAULT_PRECISION,
  decimalField,
  errorBody,
  failedOutcome,
  modeReadFailure,
} from './common.mjs';

const LABEL = 'Bitget';
const CLASSIC_PERMISSION = 'Transfer';
const UTA_PERMISSION = 'UTA mgt. (read & write)';
const refused = (text, permission) => ({ state: 'refused', text, ...(permission ? { permission } : {}) });
const CLASSIC_CODES = Object.freeze({
  40014: refused('Incorrect permissions', CLASSIC_PERMISSION),
  40025: refused('The user does not have this permission', CLASSIC_PERMISSION),
  43012: refused('Insufficient balance'),
  43117: refused('Exceeds the maximum amount that can be transferred'),
  43129: refused('Transfer coin not support or invalid coin'),
  43136: refused('The transferred account is frozen'),
  50052: refused('The asset balance will be less than 0 after transferring'),
  50059: refused('This currency cannot be transferred'),
  40909: { state: 'pending', text: 'Transfer processing' },
  43137: { state: 'pending', text: 'Transfer in progress' },
});
const UTA_CODES = Object.freeze({
  25620: refused('permission denied', UTA_PERMISSION),
  49311: refused('The current account has no permission to call this API', UTA_PERMISSION),
  25202: refused('Insufficient balance'),
  25011: refused('Transfer failed, account is in forced liquidation status'),
  43117: refused('Exceeded Max. transferable quantity'),
});
/**
 * The answer a Classic account gives GET /api/v3/account/settings: the documented 25245, or the msg a real
 * Classic account sent in the owner's live check (repair round 2, F1). Bitget's error-code pages list no code
 * for that msg, so it counts only verbatim, with a code other than the success code "00000".
 */
const CLASSIC_MSG =
  'You are in Classic Account mode, and the Unified Account API is not supported at this time';

function isClassicAnswer(body) {
  const code = codeOf(body, 'code');
  if (code === '25245') return true;
  return code !== null && code !== '00000' && body.msg === CLASSIC_MSG;
}

const STATUS = Object.freeze({
  Successful: { state: 'done', text: 'Successful' },
  Processing: { state: 'pending', text: 'Processing' },
  Failed: { state: 'refused', text: 'Failed: Bitget reports the transfer failed' },
});

export function createBitgetTransfers(client) {
  const tracked = tracksWireTypes(client);

  function dataOf(answer, what) {
    if (answer?.code !== '00000') {
      throw hold('BAD_RESPONSE', `Bitget ${what} answered code ${JSON.stringify(answer?.code ?? null)}`);
    }
    return answer.data;
  }

  function statusOutcome(rows, record) {
    const own = rows.filter((row) => row.clientOid === record.clientId);
    if (own.length !== 1) {
      return {
        state: 'unknown',
        exchangeText:
          own.length === 0
            ? 'Bitget lists no transfer with this clientOid yet'
            : 'Bitget lists this clientOid more than once',
      };
    }
    const [row] = own;
    const exchangeId = typeof row.transferId === 'string' ? row.transferId : record.outcome?.exchangeId;
    const problem = typeProblem(row, 'status', 'string', { tracked });
    const known = !problem && Object.hasOwn(STATUS, row.status) ? STATUS[row.status] : null;
    if (!known) {
      return {
        state: 'unknown',
        exchangeId,
        exchangeText: `Bitget transfer status ${problem ?? JSON.stringify(row.status)}`,
      };
    }
    return { state: known.state, exchangeId, exchangeCode: row.status, exchangeText: known.text };
  }

  async function records(record) {
    if (record.mode === 'uta') {
      const data = dataOf(
        await client.privateUtaGetV3AccountSubTransferRecord({ clientOid: record.clientId, coin: COIN }),
        'transfer records',
      );
      return rowsOf(data?.list, 'the Bitget transfer record list');
    }
    const since = Date.parse(record.createdAt);
    const data = dataOf(
      await client.privateSpotGetV2SpotAccountTransferRecords({
        coin: COIN,
        fromType: record.from,
        startTime: String(since - 60_000),
        endTime: String(Date.now() + 60_000),
        clientOid: record.clientId,
        limit: '100',
      }),
      'transfer records',
    );
    return rowsOf(data, 'the Bitget transfer records');
  }

  async function lookUp(record) {
    return statusOutcome(await records(record), record);
  }

  return {
    exchange: 'bitget',
    label: LABEL,
    precision: DEFAULT_PRECISION,
    whereToCheck: 'the Bitget transfer records (Assets > Transfer history)',
    clientIdFor: (transferId) => transferId,

    async detect() {
      let data;
      try {
        data = dataOf(await client.privateUtaGetV3AccountSettings(), 'account settings');
      } catch (error) {
        if (isClassicAnswer(errorBody(error))) {
          return {
            mode: 'classic',
            modeText: 'Classic',
            deposit: 'spot',
            trading: 'usdt_futures',
            needed: true,
          };
        }
        throw hold(
          'ACCOUNT_MODE_UNKNOWN',
          `fundkit cannot read the Bitget account mode (${modeReadFailure(error)}). Nothing was moved.`,
          { readError: error },
        );
      }
      const problem = typeProblem(data, 'accountMode', 'string', { tracked });
      if (!problem && data.accountMode === 'unified') {
        return {
          mode: 'uta',
          modeText: 'unified trading account',
          deposit: 'spot',
          trading: 'uta',
          needed: true,
        };
      }
      throw hold(
        'ACCOUNT_MODE_UNKNOWN',
        `the Bitget accountMode is ${problem ?? JSON.stringify(data.accountMode)}; fundkit moves funds only in "unified" or a Classic account. Nothing was moved.`,
      );
    },

    route(context, direction) {
      return direction === 'to_trading'
        ? { from: 'spot', to: context.trading }
        : { from: context.trading, to: 'spot' };
    },

    async depositAvailable(context) {
      if (context.mode === 'uta') {
        const rows = rowsOf(
          dataOf(await client.privateUtaGetV3AccountFundingAssets({ coin: COIN }), 'funding assets'),
          'the Bitget funding assets',
        ).filter((row) => row.coin === COIN);
        if (rows.length > 1) throw hold('AMBIGUOUS_ROWS', 'Bitget lists USDT twice in the funding assets');
        if (rows.length === 0) return { amount: '0', field: 'funding-assets (no USDT listed)' };
        return {
          amount: decimalField(rows[0], 'available', 'Bitget funding-assets available', { tracked }),
          field: 'funding-assets available',
        };
      }
      const rows = rowsOf(
        dataOf(await client.privateSpotGetV2SpotAccountAssets({ coin: COIN }), 'spot assets'),
        'the Bitget spot assets',
      ).filter((row) => row.coin === COIN);
      if (rows.length !== 1) {
        throw hold(
          'TRANSFER_AVAILABLE_UNREADABLE',
          `Bitget lists ${rows.length} USDT spot assets. Nothing was moved.`,
        );
      }
      return {
        amount: decimalField(rows[0], 'available', 'Bitget spot available', { tracked }),
        field: 'spot assets available',
      };
    },

    async tradingTransferable(context) {
      if (context.mode === 'uta') {
        const data = dataOf(
          await client.privateUtaGetV3AccountMaxTransferable({ coin: COIN }),
          'max transferable',
        );
        return {
          amount: decimalField(data, 'maxTransfer', 'Bitget max-transferable maxTransfer', { tracked }),
          field: 'max-transferable maxTransfer',
        };
      }
      const data = dataOf(
        await client.privateMixGetV2MixAccountAccount({
          symbol: 'BTCUSDT',
          productType: 'USDT-FUTURES',
          marginCoin: COIN,
        }),
        'futures account',
      );
      return {
        amount: decimalField(data, 'maxTransferOut', 'Bitget mix account maxTransferOut', { tracked }),
        field: 'mix account maxTransferOut',
      };
    },

    async send(record) {
      const uta = record.mode === 'uta';
      let data;
      try {
        const body = { fromType: record.from, toType: record.to, amount: record.amount, coin: COIN };
        data = uta
          ? dataOf(
              await client.privateUtaPostV3AccountTransfer({
                ...body,
                allowBorrow: 'no',
                clientOid: record.clientId,
              }),
              'transfer',
            )
          : dataOf(
              await client.privateSpotPostV2SpotWalletTransfer({ ...body, clientOid: record.clientId }),
              'transfer',
            );
      } catch (error) {
        if (error?.code === 'BAD_RESPONSE') return { state: 'unknown', exchangeText: error.message };
        return failedOutcome(LABEL, codeOf(errorBody(error), 'code'), uta ? UTA_CODES : CLASSIC_CODES, error);
      }
      const exchangeId = typeof data?.transferId === 'string' ? data.transferId : undefined;
      try {
        return await lookUp({ ...record, outcome: { exchangeId } });
      } catch {
        return {
          state: 'unknown',
          ...(exchangeId ? { exchangeId } : {}),
          exchangeText: 'Bitget accepted the transfer; its record could not be read now',
        };
      }
    },

    resolve(record) {
      return lookUp(record);
    },
  };
}
