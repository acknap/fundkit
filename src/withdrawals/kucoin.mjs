// KuCoin withdrawals of USDT to the hot wallet (spec Phase C, decision 5): from the Funding account (MAIN) of a
// Classic account (POST /api/v3/withdrawals), from FUNDING in a unified account (POST /api/ua/v2/asset/withdrawal),
// always with withdrawType=ADDRESS, isInner=false, the chain id, feeDeductType=EXTERNAL (the fee on top) and the
// withdrawal id as `remark`. KuCoin takes no client id: a withdrawal whose answer was lost is found by its `remark`,
// else by address, chain, amount and time. Mode detection and the available USDT are Phase B's.
//
// Sources (read 2026-12-11/12):
// - KuCoin's API specification, https://github.com/Kucoin/kucoin-universal-sdk/blob/main/spec/rest/api/openapi-account-withdrawal.json:
//   POST /api/v3/withdrawals {currency, toAddress, amount, withdrawType (ADDRESS), chain ("it is recommended to
//   specify the chain parameter instead of using the default chain"), isInner, remark, feeDeductType ("EXTERNAL:
//   Deduct the transaction fees from your main account")}; answer data {withdrawalId}. GET /api/v1/withdrawals/quotas
//   {currency, chain}: data {withdrawMinFee "Minimum withdrawal fee", withdrawMinSize, isWithdrawEnabled (boolean),
//   precision (integer)}. GET /api/v1/withdrawals {currency, startAt, endAt, currentPage, pageSize}: items {id, chain,
//   status (PROCESSING, REVIEW, WALLET_PROCESSING, SUCCESS, FAILURE), address, amount, fee, walletTxId, createdAt,
//   remark}.
// - https://www.kucoin.com/docs-new/v2/rest/ua/withdrawal.md: POST /api/ua/v2/asset/withdrawal {currency, chain,
//   amount, toAddress, remark, isInner, withdrawType, feeDeductType (INTERNAL, EXTERNAL "Deduct the transaction fee
//   from the main account")}; "If the withdrawal address whitelist is enabled, the address and blockchain network
//   must match a saved favorite address". https://www.kucoin.com/docs-new/v2/rest/ua/withdrawal-quota.md: GET
//   /api/ua/v2/withdrawals/quotas {currency, chain, isInner, withdrawType}: data {isWithdrawEnabled, withdrawMinSize,
//   minWithdrawFee, precision}. https://www.kucoin.com/docs-new/v2/rest/ua/withdrawal-history.md: GET
//   /api/ua/v2/asset/withdrawal/history: items {id, chain, status (FAILURE, PRE_SUCCESS, PROCESSING,
//   RISK_MGT_REJECTED, ROLLBACK, ROLLBACKING, SUCCESS, TRM_MGT_REJECTED, WAIT_RISK_MGT, WAIT_TRM_MGT), address,
//   amount, fee, failureReasonMsg, walletTxId, createdAt, remark}.
// - GET /api/v3/currencies/{currency} (public, the same answer the top-up venue reads): chains[] {chainId,
//   withdrawFeeRate, contractAddress}; the fee is one fixed figure only while withdrawFeeRate is absent, empty or zero.
// - https://www.kucoin.com/docs-new/error-code/spot.md: 110003 "Withdrawal limit exceeded"; 115007 "Insufficient
//   account balance. Withdrawals are only supported from the funds account."; 200004 "Balance insufficient"; 260210
//   "withdraw.disabled"; 400006 "The requested ip address is not on the api whitelist"; 400007 "Access Denied". The
//   UTA withdrawal page: 260325 "Already set withdraw whitelist, this address is not favorite address".
//   https://www.kucoin.com/docs-new/v2/error-code/uta-api.md: 331003, 331008, 331014, 331015, 331018, 331020,
//   331021, 331022, 331023, 331024, 331032, 331035, 331036.

import { compareDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import { uaRequest } from '../transfers/kucoin-ua.mjs';
import { COIN, contractMatches, only, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import { CLOCK_SLACK_MS } from '../transfers/common.mjs';
import {
  configDecimal,
  configUnreadable,
  errorCode,
  failedSend,
  fixedFee,
  precisionDigits,
  sameAddress,
  soleRow,
  statusOutcome,
  txHashOf,
} from './common.mjs';
import { isWithdrawalId } from './record.mjs';

const LABEL = 'KuCoin';
const ADDRESS_ACTION =
  'Add the hot wallet with this chain to the KuCoin withdrawal address book (favorite addresses) and wait out any new-address restriction, then prepare again';
const IP = "this server's IP on the key's IP whitelist";
const CODES = Object.freeze({
  200004: { cause: 'balance', text: 'Balance insufficient' },
  115007: {
    cause: 'balance',
    text: 'Insufficient account balance. Withdrawals are only supported from the funds account.',
  },
  110003: { cause: 'limit', text: 'Withdrawal limit exceeded.' },
  260210: {
    cause: 'disabled',
    text: 'withdraw.disabled -- Currency/Chain withdraw is closed, or user is frozen to withdraw',
  },
  260325: {
    cause: 'address',
    text: 'Already set withdraw whitelist, this address is not favorite address',
    action: ADDRESS_ACTION,
  },
  400006: {
    cause: 'permission',
    text: 'The requested ip address is not on the api whitelist',
    permission: IP,
  },
  400007: { cause: 'permission', text: 'Access Denied', permission: 'Withdrawal' },
  331035: { cause: 'balance', text: 'Insufficient available balance.' },
  331036: { cause: 'balance', text: 'Insufficient balance. Some of your funds are currently locked.' },
  331018: { cause: 'precision', text: 'The withdrawal amount exceeds the maximum allowed precision.' },
  331008: { cause: 'disabled', text: 'Withdrawals are currently disabled. Please try again later.' },
  331021: { cause: 'disabled', text: 'Withdrawals on this blockchain are temporarily unavailable.' },
  331014: {
    cause: 'address',
    text: 'The specified address was not found in your address book.',
    action: ADDRESS_ACTION,
  },
  331015: {
    cause: 'address',
    text: 'This address is not in your whitelist. Please add it as a trusted address first.',
    action: ADDRESS_ACTION,
  },
  331020: {
    cause: 'address',
    text: 'New withdrawal addresses cannot be used within 24 hours of being added.',
    action: 'Wait until 24 hours have passed since the hot wallet was added on KuCoin, then prepare again',
  },
  331022: { cause: 'limit', text: 'Insufficient withdrawal quota for this currency.' },
  331023: { cause: 'limit', text: 'The withdrawal amount exceeds the maximum limit per transaction.' },
  331024: { cause: 'limit', text: 'You have reached the maximum number of on-chain withdrawals allowed.' },
  331032: { cause: 'limit', text: 'The withdrawal quota is insufficient or unavailable.' },
  331003: { cause: 'locked', text: 'Withdrawal is not available for your account.' },
});
const STATUS = Object.freeze({
  PROCESSING: ['pending', 'PROCESSING'],
  REVIEW: ['pending', 'REVIEW'],
  WALLET_PROCESSING: ['pending', 'WALLET_PROCESSING'],
  WAIT_RISK_MGT: ['pending', 'WAIT_RISK_MGT: Waiting for risk review'],
  WAIT_TRM_MGT: ['pending', 'WAIT_TRM_MGT: Waiting for transaction monitoring'],
  ROLLBACKING: ['pending', 'ROLLBACKING: Rolling back'],
  PRE_SUCCESS: ['pending', 'PRE_SUCCESS: credited before final confirmation'],
  SUCCESS: ['success', 'SUCCESS'],
  FAILURE: ['failed', 'FAILURE'],
  RISK_MGT_REJECTED: ['failed', 'RISK_MGT_REJECTED: rejected by risk control'],
  TRM_MGT_REJECTED: ['failed', 'TRM_MGT_REJECTED: rejected by transaction risk monitoring'],
  ROLLBACK: ['failed', 'ROLLBACK: Rollback completed'],
});
const PAGE = 50;
const PAGES = 10;

export function createKucoinWithdrawals(client, transfers) {
  const tracked = tracksWireTypes(client);

  function dataOf(answer, what) {
    if (answer?.code !== '200000' || answer.data === null || typeof answer.data !== 'object') {
      throw hold('BAD_RESPONSE', `KuCoin ${what} answered code ${JSON.stringify(answer?.code ?? null)}`);
    }
    return answer.data;
  }

  function rowOutcome(row) {
    const problem = typeProblem(row, 'status', 'string', { tracked });
    if (problem) {
      return { state: 'unknown', exchangeText: `the KuCoin withdrawal record status is ${problem}` };
    }
    const outcome = statusOutcome(LABEL, STATUS, row.status, {
      ...(typeof row.id === 'string' ? { exchangeId: row.id } : {}),
    });
    if (
      outcome.state === 'failed' &&
      typeof row.failureReasonMsg === 'string' &&
      row.failureReasonMsg !== ''
    ) {
      outcome.reason = row.failureReasonMsg;
    }
    if (outcome.state === 'success') {
      outcome.txId = typeof row.walletTxId === 'string' ? row.walletTxId : null;
      outcome.txHash = txHashOf(row.walletTxId);
      if (typeof row.fee === 'string') outcome.fee = row.fee;
    }
    return outcome;
  }

  /** Withdrawal rows of USDT since the journaled time (pages of 50). */
  async function rows(record) {
    const uta = record.plan.mode === 'uta';
    const found = [];
    for (let currentPage = 1; currentPage <= PAGES; currentPage += 1) {
      const params = {
        currency: COIN,
        startAt: Date.parse(record.journaledAt) - CLOCK_SLACK_MS,
        endAt: Date.now(),
        currentPage,
        pageSize: PAGE,
      };
      const data = dataOf(
        uta
          ? await uaRequest(client, 'GET', 'asset/withdrawal/history', params)
          : await client.privateGetWithdrawals(params),
        'withdrawal history',
      );
      const items = rowsOf(data.items, 'the KuCoin withdrawal history items');
      found.push(...items);
      if (items.length < PAGE) return { rows: found, complete: true };
    }
    return { rows: found, complete: false };
  }

  return {
    exchange: 'kucoin',
    label: LABEL,
    feeMode: 'on_top',
    feeModeText: 'feeDeductType=EXTERNAL: KuCoin takes the fee from the account, on top of the amount',
    whereToCheck: 'the KuCoin withdrawal history (Assets > History > Withdrawals)',
    detect: () => transfers.detect(),
    source: (context) =>
      context.mode === 'uta'
        ? { account: 'FUNDING', label: 'Funding' }
        : { account: 'MAIN', label: 'Funding' },
    available: (context) => transfers.depositAvailable(context),
    clientIdFor: (withdrawalId) => withdrawalId,

    async config(network, context) {
      const id = network.ids.kucoin;
      const currency = dataOf(await client.publicGetCurrenciesCurrency({ currency: COIN }), 'currency');
      const chains = rowsOf(currency.chains, 'the KuCoin USDT chains').filter(
        (entry) => entry.chainId === id,
      );
      if (chains.length === 0) throw hold('NETWORK_NOT_LISTED', `KuCoin lists no USDT chain ${id}`);
      const chain = only(chains, `KuCoin USDT chain ${id}`);
      if (!contractMatches(network, chain, 'contractAddress', { tracked })) {
        throw hold(
          'CONTRACT_MISMATCH',
          `KuCoin ${id} USDT contract is not ${network.usdt} (${network.label})`,
        );
      }
      const uta = context.mode === 'uta';
      const quota = dataOf(
        uta
          ? await uaRequest(client, 'GET', 'withdrawals/quotas', {
              currency: COIN,
              chain: id,
              isInner: false,
              withdrawType: 'ADDRESS',
            })
          : await client.privateGetWithdrawalsQuotas({ currency: COIN, chain: id }),
        'withdrawal quotas',
      );
      if (
        typeof quota.isWithdrawEnabled !== 'boolean' ||
        typeProblem(quota, 'isWithdrawEnabled', 'boolean', { tracked })
      ) {
        throw configUnreadable(
          LABEL,
          network,
          'isWithdrawEnabled',
          JSON.stringify(quota.isWithdrawEnabled ?? null),
        );
      }
      const feeKey = uta ? 'minWithdrawFee' : 'withdrawMinFee';
      return {
        chain: id,
        enabled: quota.isWithdrawEnabled,
        reason: `KuCoin has USDT withdrawals on ${network.label} disabled now (isWithdrawEnabled false)`,
        fee: fixedFee(
          LABEL,
          network,
          quota,
          feeKey,
          feeKey,
          [{ row: chain, key: 'withdrawFeeRate', field: 'withdrawFeeRate' }],
          {
            tracked,
          },
        ),
        feeField: `withdrawals quotas ${feeKey}`,
        minimum: configDecimal(LABEL, network, quota, 'withdrawMinSize', 'withdrawMinSize', { tracked }),
        minimumField: 'withdrawals quotas withdrawMinSize',
        precision: precisionDigits(LABEL, network, quota, 'precision', 'precision', {
          documented: 'integer',
          tracked,
        }),
        readAt: new Date().toISOString(),
      };
    },

    async send(record, context) {
      const { plan } = record;
      const body = {
        currency: COIN,
        toAddress: plan.hotWallet,
        amount: plan.amount,
        withdrawType: 'ADDRESS',
        chain: plan.network.exchangeChain,
        isInner: false,
        remark: record.withdrawalId,
        feeDeductType: 'EXTERNAL',
      };
      let answer;
      try {
        answer =
          context.mode === 'uta'
            ? await uaRequest(client, 'POST', 'asset/withdrawal', body)
            : await client.privatePostWithdrawals(body);
      } catch (error) {
        return failedSend(LABEL, errorCode(error), CODES, error);
      }
      const id = answer?.code === '200000' ? answer.data?.withdrawalId : undefined;
      if (typeof id !== 'string' || id === '') {
        return { state: 'unknown', exchangeText: 'the KuCoin answer carries no withdrawalId' };
      }
      return {
        state: 'pending',
        exchangeId: id,
        exchangeText: `KuCoin accepted the withdrawal (withdrawalId ${id})`,
      };
    },

    /**
     * By the withdrawalId of the answer; else the row whose remark is this withdrawal's id; else address, chain,
     * amount and time, where a row another withdrawal holds or names is no candidate (decision 5).
     */
    async resolve(record, { claimed = new Set(), open = [] } = {}) {
      const { plan } = record;
      const { rows: found, complete } = await rows(record);
      const id = record.outcome?.exchangeId;
      const by = (rowsFound, what) => {
        if (rowsFound.length === 1) return rowOutcome(rowsFound[0]);
        return {
          state: 'unknown',
          notListed: rowsFound.length === 0,
          ...(id ? { exchangeId: id } : {}),
          exchangeText: `the KuCoin withdrawal history lists ${rowsFound.length === 0 ? 'no' : rowsFound.length} withdrawals ${what}${complete ? '' : ' in the pages read'}`,
        };
      };
      if (id) {
        return by(
          found.filter((row) => row.id === id),
          `with withdrawalId ${id}`,
        );
      }
      const remarked = found.filter((row) => row.remark === record.withdrawalId);
      if (remarked.length > 0) return by(remarked, `with remark ${record.withdrawalId}`);
      const matching = found.filter(
        (row) =>
          !(typeof row.remark === 'string' && isWithdrawalId(row.remark)) &&
          row.chain === plan.network.exchangeChain &&
          sameAddress(row.address, plan.hotWallet) &&
          typeof row.amount === 'string' &&
          /^\d+(?:\.\d+)?$/.test(row.amount) &&
          compareDecimal(row.amount, plan.amount) === 0 &&
          Number.isSafeInteger(row.createdAt),
      );
      const { row, reason } = soleRow(matching, {
        idOf: (entry) => String(entry.id),
        timeOf: (entry) => entry.createdAt,
        record,
        claimed,
        open,
      });
      if (row) return { ...rowOutcome(row), historyId: String(row.id) };
      return {
        state: 'unknown',
        notListed: true,
        exchangeText: `the KuCoin withdrawal history shows ${reason}${complete ? '' : ' in the pages read'}`,
      };
    },
  };
}
