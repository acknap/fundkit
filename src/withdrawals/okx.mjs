// OKX withdrawals of USDT from the funding account (6) to the hot wallet, on chain (`dest=4`), with the fee on
// top (`amt` excludes it) and a clientId (spec Phase C, decision 5). OKX lists no USDT on BSC (NETWORKS.bsc.ids.okx
// is null), so only Arbitrum One is used.
//
// Source (read 2026-12-11/12): https://www.okx.com/docs-v5/en/
// - "Withdrawal" POST /api/v5/asset/withdrawal {ccy, amt ("Withdrawal fee is not included in withdrawal amount"),
//   dest ("4: on-chain withdrawal"), toAddr ("should be a trusted address/account"), chain, clientId ("up to 32"
//   case-sensitive alphanumerics)}; answer data[] {wdId, clientId, amt, chain}.
// - "Get currencies" GET /api/v5/asset/currencies: rows {chain, canWd (Boolean), fee ("The fixed withdrawal fee"),
//   minWd, wdTickSz ("The withdrawal precision, indicating the number of digits after the decimal point"),
//   burningFeeRate ("Some currencies may charge combustion fees ... the withdrawal quantity ... multiplied by the
//   burning fee rate"), ctAddr}; minFee/maxFee are deprecated and not read.
// - "Get withdrawal history" GET /api/v5/asset/withdrawal-history {wdId, clientId}: rows {wdId, clientId, txId, state
//   (String), fee, amt, to, chain}. States: pending 19, 17, 10, 0, 4/5/6/8/9/12, 7, 1, 15, 16, -3; final -2
//   Canceled, -1 Failed, 2 Success.
// - Error codes: 50030 "You don't have permission to use this API endpoint"; 50110 "Your IP {param0} is not included
//   in your API key's IP whitelist."; 50120 "This API key doesn't have permission to use this function"; 58010 "Chain
//   {chain} isn't supported"; 58201 daily limit; 58203 "Please add a withdrawal address."; 58205 upper limit; 58206
//   lower limit; 58207 "Withdrawal address isn't on the verified address list."; 58214 suspended for maintenance;
//   58219 "You cannot withdraw crypto within 24 hours after changing your mobile number, email address, or Google
//   Authenticator."; 58229 "Insufficient funding account balance to pay fees"; 58239 "You can't withdraw to a private
//   wallet via API."; 58248 "Due to local regulations, API withdrawal isn't allowed."; 58254 digital signature or
//   satoshi test before withdrawing to a private wallet via API; 58256-58258 stablecoin and crypto limits; 58350
//   "Insufficient balance."; 58405 "Withdrawal suspended". 58404 "ClientId already exists" is not a refusal: a
//   withdrawal with this clientId may exist, so it is unknown.

import { hold } from '../errors.mjs';
import { COIN, contractMatches, requireType, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import {
  configDecimal,
  configUnreadable,
  errorCode,
  failedSend,
  fixedFee,
  precisionDigits,
  sameAddress,
  statusOutcome,
  txHashOf,
} from './common.mjs';

const LABEL = 'OKX';
const PERMISSION = 'Withdraw';
const ADDRESS_ACTION =
  'Add the hot wallet as a verified withdrawal address on OKX (and complete what OKX asks for API withdrawals to a private wallet), then prepare again';
const CODES = Object.freeze({
  58350: { cause: 'balance', text: 'Insufficient balance.' },
  58229: { cause: 'balance', text: 'Insufficient funding account balance to pay fees' },
  58206: { cause: 'minimum', text: 'Withdrawal amount is less than the lower limit.' },
  58205: { cause: 'limit', text: 'Withdrawal amount exceeds the upper limit.' },
  58201: { cause: 'limit', text: 'Withdrawal amount exceeds daily withdrawal limit.' },
  58256: {
    cause: 'limit',
    text: 'You can withdraw stablecoins valued at up to the daily limit every 24 hours.',
  },
  58257: {
    cause: 'limit',
    text: 'You can withdraw stablecoins valued at up to the monthly limit every month.',
  },
  58258: { cause: 'limit', text: 'You can withdraw crypto valued at up to the daily limit every 24 hours.' },
  58405: { cause: 'disabled', text: 'Withdrawal suspended' },
  58214: { cause: 'disabled', text: 'Withdrawals suspended due to chain maintenance' },
  58010: { cause: 'disabled', text: "Chain isn't supported" },
  58207: {
    cause: 'address',
    text: "Withdrawal address isn't on the verified address list.",
    action: ADDRESS_ACTION,
  },
  58203: { cause: 'address', text: 'Please add a withdrawal address.', action: ADDRESS_ACTION },
  58239: {
    cause: 'address',
    text: "You can't withdraw to a private wallet via API. Please withdraw via our app or website instead.",
    action: ADDRESS_ACTION,
  },
  58254: {
    cause: 'address',
    text: 'Due to local compliance requirements, please complete the digital signature or satoshi test via our app or website first before withdrawing to a private wallet via API.',
    action: ADDRESS_ACTION,
  },
  58248: {
    cause: 'address',
    text: "Due to local regulations, API withdrawal isn't allowed. Withdraw using OKX app or web.",
    action: ADDRESS_ACTION,
  },
  50030: {
    cause: 'permission',
    text: "You don't have permission to use this API endpoint",
    permission: PERMISSION,
  },
  50120: {
    cause: 'permission',
    text: "This API key doesn't have permission to use this function",
    permission: PERMISSION,
  },
  50110: {
    cause: 'permission',
    text: "Your IP is not included in your API key's IP whitelist.",
    permission: "this server's IP on the key's IP whitelist",
  },
  58219: {
    cause: 'locked',
    text: 'You cannot withdraw crypto within 24 hours after changing your mobile number, email address, or Google Authenticator.',
  },
});
const PENDING = {
  19: 'insufficient balance in the hot wallet',
  17: 'Pending response from Travel Rule vendor',
  10: 'Waiting transfer',
  0: 'Waiting withdrawal',
  4: 'Waiting manual review',
  5: 'Waiting manual review',
  6: 'Waiting manual review',
  8: 'Waiting manual review',
  9: 'Waiting manual review',
  12: 'Waiting manual review',
  7: 'Approved',
  1: 'Broadcasting your transaction to chain',
  15: 'Pending transaction validation',
  16: 'Due to local laws and regulations, your withdrawal may take up to 24 hours to arrive',
  '-3': 'Canceling',
};
const STATUS = Object.freeze({
  ...Object.fromEntries(
    Object.entries(PENDING).map(([state, text]) => [state, ['pending', `${state}: ${text}`]]),
  ),
  '-2': ['failed', '-2: Canceled'],
  '-1': ['failed', '-1: Failed'],
  2: ['success', '2: Success'],
});

export function createOkxWithdrawals(client, transfers) {
  const tracked = tracksWireTypes(client);

  function dataOf(answer, what) {
    if (answer?.code !== '0') {
      throw hold('BAD_RESPONSE', `OKX ${what} answered code ${JSON.stringify(answer?.code ?? null)}`);
    }
    return rowsOf(answer.data, `the OKX ${what} data`);
  }

  return {
    exchange: 'okx',
    label: LABEL,
    feeMode: 'on_top',
    feeModeText: 'amt excludes the fee: OKX adds the fee to the amount',
    whereToCheck:
      'the OKX withdrawal history (Assets > History > Withdrawal) or GET /api/v5/asset/withdrawal-history',
    detect: () => transfers.detect(),
    source: () => ({ account: '6', label: 'Funding' }),
    available: (context) => transfers.depositAvailable(context),
    clientIdFor: (withdrawalId) => withdrawalId.slice(3),

    async config(network) {
      const id = network.ids.okx;
      if (!id) throw hold('NETWORK_NOT_LISTED', `OKX lists no USDT on ${network.label}`);
      const rows = dataOf(await client.privateGetAssetCurrencies({ ccy: COIN }), 'currencies').filter(
        (row) => row.ccy === COIN && row.chain === id,
      );
      if (rows.length === 0) throw hold('NETWORK_NOT_LISTED', `OKX lists no USDT chain ${id}`);
      if (rows.length > 1) {
        throw hold('AMBIGUOUS_ROWS', `OKX lists the USDT chain ${id} ${rows.length} times`);
      }
      const [row] = rows;
      requireType(row, 'ctAddr', 'string', { tracked, optional: true, what: 'the OKX USDT ctAddr' });
      if (
        typeof row.ctAddr === 'string' &&
        row.ctAddr !== '' &&
        !contractMatches(network, row, 'ctAddr', { tracked, suffix: true })
      ) {
        throw hold(
          'CONTRACT_MISMATCH',
          `OKX ${id} USDT ctAddr does not name ${network.usdt} (${network.label})`,
        );
      }
      if (typeof row.canWd !== 'boolean' || typeProblem(row, 'canWd', 'boolean', { tracked })) {
        throw configUnreadable(LABEL, network, 'canWd', JSON.stringify(row.canWd ?? null));
      }
      return {
        chain: id,
        enabled: row.canWd,
        reason: `OKX has USDT withdrawals on ${network.label} closed now (canWd false)`,
        fee: fixedFee(
          LABEL,
          network,
          row,
          'fee',
          'fee',
          [{ row, key: 'burningFeeRate', field: 'burningFeeRate' }],
          { tracked },
        ),
        feeField: 'currencies fee',
        minimum: configDecimal(LABEL, network, row, 'minWd', 'minWd', { tracked }),
        minimumField: 'currencies minWd',
        precision: precisionDigits(LABEL, network, row, 'wdTickSz', 'wdTickSz', { tracked }),
        readAt: new Date().toISOString(),
      };
    },

    async send(record) {
      const { plan } = record;
      let answer;
      try {
        answer = await client.privatePostAssetWithdrawal({
          ccy: COIN,
          amt: plan.amount,
          dest: '4',
          toAddr: plan.hotWallet,
          chain: plan.network.exchangeChain,
          clientId: record.clientId,
        });
      } catch (error) {
        return failedSend(LABEL, errorCode(error), CODES, error);
      }
      const row =
        answer?.code === '0' && Array.isArray(answer.data) && answer.data.length === 1
          ? answer.data[0]
          : null;
      if (typeof row?.wdId !== 'string' || row.wdId === '') {
        return { state: 'unknown', exchangeText: 'the OKX answer carries no wdId' };
      }
      return {
        state: 'pending',
        exchangeId: row.wdId,
        exchangeText: `OKX accepted the withdrawal (wdId ${row.wdId})`,
      };
    },

    /** The withdrawal-history row with this withdrawal's clientId (decision 5). */
    async resolve(record) {
      const { plan } = record;
      const own = dataOf(
        await client.privateGetAssetWithdrawalHistory({ ccy: COIN, clientId: record.clientId }),
        'withdrawal history',
      ).filter((row) => row.clientId === record.clientId);
      if (own.length !== 1) {
        return {
          state: 'unknown',
          notListed: own.length === 0,
          exchangeText:
            own.length === 0
              ? `the OKX withdrawal history lists no withdrawal with clientId ${record.clientId} yet`
              : `the OKX withdrawal history lists ${own.length} withdrawals with clientId ${record.clientId}`,
        };
      }
      const [row] = own;
      requireType(row, 'state', 'string', { tracked, what: 'the OKX withdrawal record' });
      if (typeof row.to === 'string' && !sameAddress(row.to, plan.hotWallet)) {
        return {
          state: 'unknown',
          exchangeText: `the OKX withdrawal record with this clientId names the address ${row.to}, not the hot wallet`,
        };
      }
      const outcome = statusOutcome(LABEL, STATUS, row.state, {
        ...(typeof row.wdId === 'string' ? { exchangeId: row.wdId } : {}),
      });
      if (outcome.state === 'success') {
        outcome.txId = typeof row.txId === 'string' ? row.txId : null;
        outcome.txHash = txHashOf(row.txId);
        if (typeof row.fee === 'string') outcome.fee = row.fee;
      }
      if (outcome.state === 'failed' && typeof row.note === 'string' && row.note !== '') {
        outcome.reason = row.note;
      }
      return outcome;
    },
  };
}
