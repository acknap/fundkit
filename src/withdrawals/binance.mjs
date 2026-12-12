// Binance withdrawals of USDT from the Spot wallet (`MAIN`, `walletType=0`) to the hot wallet, in every account
// mode (spec Phase C, decisions 3 and 5). Binance documents no fee mode for this endpoint; the owner's live check on
// 2026-12-12 (classic, MAIN, BNB Smart Chain: 5 USDT requested, 5 debited, 4.99 arrived, fee 0.01) showed that it
// takes the fee from the amount sent. So the fee mode is `deducted`: fundkit sends amount + fee (the plan's debit) so
// that the amount arrives; the minimum and the precision are decided on that figure, and any fee change after the
// card holds (WITHDRAW_FEE_CHANGED). A record journaled with the fee mode `unverified` sends its amount unchanged.
//
// Sources (read 2026-12-11/12):
// - https://developers.binance.com/docs/wallet/capital/withdraw: POST /sapi/v1/capital/withdraw/apply {coin,
//   address, amount, network, withdrawOrderId "client side id for withdrawal, if provide here, can be used in GET
//   /sapi/v1/capital/withdraw/history for query", walletType "0-spot wallet, 1-funding wallet. Default walletType
//   is the current "selected wallet""}; answer {"id": "<string>"}. The page does not say whether the fee is added
//   to the amount or taken from it.
// - https://developers.binance.com/docs/wallet/capital (All Coins' Information, GET /sapi/v1/capital/config/getall):
//   networkList[] {network, withdrawEnable (boolean), withdrawFee, withdrawMin, withdrawIntegerMultiple (strings),
//   contractAddress}.
// - https://developers.binance.com/docs/wallet/capital/withdraw-history: GET /sapi/v1/capital/withdraw/history
//   {withdrawOrderId, startTime, endTime ("If withdrawOrderId is sent, time between startTime and endTime must be
//   less than 7 days")}; rows {id, amount, transactionFee, status (integer) "0: Email Sent, 2: Awaiting Approval
//   3: Rejected 4: Processing 6: Completed", address, txId, network, withdrawOrderId, info "reason for withdrawal
//   failure"}.
// - https://developers.binance.com/docs/wallet/error-code: -4026 insufficient balance; -4022 minimum; -4028 "The
//   amount of withdrawal must be greater than the Commission."; -4021 multiple; -4019 "Current asset is not open
//   for withdrawal."; -4012 "White list is not opened."; -4035 "This address is not on the whitelist."; -4036
//   "The new address needs to be withdrawn in {0} hours."; -4023 24-hour maximum; -4016 and -4017 the 24 hours
//   after a password or 2FA change; -2015 "Invalid API-key, IP, or permissions for action."; -1002 UNAUTHORIZED.
// - https://developers.binance.com/docs/wallet/general-info: an HTTP 5XX means the execution status is UNKNOWN.

import { compareDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import {
  COIN,
  contractMatches,
  integerOf,
  only,
  requireType,
  rowsOf,
  typeProblem,
} from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import { CLOCK_SLACK_MS } from '../transfers/common.mjs';
import {
  configDecimal,
  configUnreadable,
  errorCode,
  failedSend,
  fixedFee,
  sameAddress,
  statusOutcome,
  stepDecimals,
  txHashOf,
} from './common.mjs';
import { amountSent } from './plan.mjs';

const LABEL = 'Binance';
const PERMISSION = 'Enable Withdrawals';
const ADDRESS_ACTION =
  'Add the hot wallet to the Binance withdrawal address whitelist (and wait out any new-address period), then prepare again';
const CODES = Object.freeze({
  '-4026': {
    cause: 'balance',
    text: 'CAPITAL_WITHDRAW_USER_ASSET_NOT_ENOUGH: You have insufficient balance.',
  },
  '-4022': {
    cause: 'minimum',
    text: 'CAPITAL_WITHDRAW_MIN_AMOUNT: Not less than the minimum pick-up quantity.',
  },
  '-4028': {
    cause: 'minimum',
    text: 'CAPITAL_WITHDRAW_MORE_THAN_FEE: The amount of withdrawal must be greater than the Commission.',
  },
  '-4021': {
    cause: 'precision',
    text: 'CAPITAL_WITHDRAW_AMOUNT_MULTIPLE: the amount is not an allowed multiple.',
  },
  '-4019': {
    cause: 'disabled',
    text: 'CAPITAL_WITHDRAW_ASSET_PROHIBIT: Current asset is not open for withdrawal.',
  },
  '-4012': {
    cause: 'address',
    text: 'CAPITAL_WHITELIST_CLOSE: White list is not opened.',
    action: ADDRESS_ACTION,
  },
  '-4035': {
    cause: 'address',
    text: 'CAPITAL_WITHDRAW_NOT_WHITE_ADDRESS: This address is not on the whitelist.',
    action: ADDRESS_ACTION,
  },
  '-4036': {
    cause: 'address',
    text: 'CAPITAL_WITHDRAW_NEW_ADDRESS: The new address needs to be withdrawn in {0} hours.',
    action: 'Wait until Binance allows withdrawals to the newly added hot-wallet address, then prepare again',
  },
  '-4023': {
    cause: 'limit',
    text: 'CAPITAL_WITHDRAW_MAX_AMOUNT: Within 24 hours, the withdrawal exceeds the maximum amount.',
  },
  '-4016': {
    cause: 'locked',
    text: 'CAPITAL_WITHDRAW_RESTRICTED_PASSWORD: Within 24 hours after password modification, withdrawal is prohibited.',
  },
  '-4017': {
    cause: 'locked',
    text: 'CAPITAL_WITHDRAW_RESTRICTED_UNBIND_2FA: Within 24 hours after the release of 2FA, withdrawal is prohibited.',
  },
  '-2015': {
    cause: 'permission',
    text: 'REJECTED_MBX_KEY: Invalid API-key, IP, or permissions for action.',
    permission: PERMISSION,
  },
  '-1002': {
    cause: 'permission',
    text: 'UNAUTHORIZED: You are not authorized to execute this request.',
    permission: PERMISSION,
  },
});
/** Withdraw history `status` (integer): state, text, funds returned (never documented by Binance). */
const STATUS = Object.freeze({
  0: ['pending', 'Email Sent'],
  2: ['pending', 'Awaiting Approval'],
  4: ['pending', 'Processing'],
  6: ['success', 'Completed'],
  3: ['failed', 'Rejected'],
});
const WEEK_MS = 7 * 24 * 60 * 60_000;

export function createBinanceWithdrawals(client, transfers) {
  const tracked = tracksWireTypes(client);

  async function networkRow(network) {
    const coins = rowsOf(await client.sapiGetCapitalConfigGetall(), 'the Binance coin list');
    const coin = only(
      coins.filter((entry) => entry.coin === COIN),
      'USDT entry in the Binance coin list',
    );
    const row = only(
      rowsOf(coin.networkList, 'the Binance USDT networkList').filter(
        (entry) => entry.network === network.ids.binance,
      ),
      `Binance USDT network ${network.ids.binance}`,
    );
    if (!contractMatches(network, row, 'contractAddress', { tracked })) {
      throw hold(
        'CONTRACT_MISMATCH',
        `Binance ${network.ids.binance} USDT contract is not ${network.usdt} (${network.label})`,
      );
    }
    return row;
  }

  return {
    exchange: 'binance',
    label: LABEL,
    feeMode: 'deducted',
    feeModeText:
      'Binance takes the fee from the amount sent (observed live on 2026-12-12); fundkit sends the amount plus the fee, so that the amount arrives',
    whereToCheck: 'the Binance withdrawal history (Wallet > Transaction History > Withdraw)',
    detect: () => transfers.detect(),
    source: () => ({ account: 'MAIN', label: 'Spot' }),
    available: (context) => transfers.depositAvailable(context, 'MAIN'),
    clientIdFor: (withdrawalId) => withdrawalId.slice(3),

    async config(network) {
      const row = await networkRow(network);
      if (
        typeof row.withdrawEnable !== 'boolean' ||
        typeProblem(row, 'withdrawEnable', 'boolean', { tracked })
      ) {
        throw configUnreadable(LABEL, network, 'withdrawEnable', JSON.stringify(row.withdrawEnable ?? null));
      }
      const fee = fixedFee(LABEL, network, row, 'withdrawFee', 'withdrawFee', [], { tracked });
      const minimum = configDecimal(LABEL, network, row, 'withdrawMin', 'withdrawMin', { tracked });
      const step = configDecimal(LABEL, network, row, 'withdrawIntegerMultiple', 'withdrawIntegerMultiple', {
        tracked,
      });
      return {
        chain: network.ids.binance,
        enabled: row.withdrawEnable,
        reason: `Binance has USDT withdrawals on ${network.label} disabled now (withdrawEnable false)`,
        fee,
        feeField: 'networkList withdrawFee',
        minimum,
        minimumField: 'networkList withdrawMin',
        precision: stepDecimals(step),
        step,
        stepField: 'withdrawIntegerMultiple',
        readAt: new Date().toISOString(),
      };
    },

    async send(record) {
      const { plan } = record;
      let answer;
      try {
        answer = await client.sapiPostCapitalWithdrawApply({
          coin: COIN,
          address: plan.hotWallet,
          amount: amountSent(plan),
          network: plan.network.exchangeChain,
          withdrawOrderId: record.clientId,
          walletType: 0,
        });
      } catch (error) {
        return failedSend(LABEL, errorCode(error), CODES, error);
      }
      if (typeof answer?.id !== 'string' || answer.id === '') {
        return { state: 'unknown', exchangeText: 'the Binance answer carries no withdrawal id' };
      }
      return {
        state: 'pending',
        exchangeId: answer.id,
        exchangeText: `Binance accepted the withdrawal (id ${answer.id})`,
      };
    },

    /** The history row with this withdrawal's withdrawOrderId (decision 5). */
    async resolve(record) {
      const { plan } = record;
      const start = Date.parse(record.journaledAt) - CLOCK_SLACK_MS;
      const rows = rowsOf(
        await client.sapiGetCapitalWithdrawHistory({
          coin: COIN,
          withdrawOrderId: record.clientId,
          startTime: start,
          endTime: Math.min(Date.now(), start + WEEK_MS - CLOCK_SLACK_MS),
        }),
        'the Binance withdrawal history',
      );
      const own = rows.filter((row) => row.withdrawOrderId === record.clientId);
      if (own.length !== 1) {
        return {
          state: 'unknown',
          notListed: own.length === 0,
          exchangeText:
            own.length === 0
              ? `the Binance withdrawal history lists no withdrawal with withdrawOrderId ${record.clientId} yet`
              : `the Binance withdrawal history lists ${own.length} withdrawals with withdrawOrderId ${record.clientId}`,
        };
      }
      const [row] = own;
      const what = 'the Binance withdrawal record';
      requireType(row, 'status', 'integer', { tracked, what });
      if (typeof row.address === 'string' && !sameAddress(row.address, plan.hotWallet)) {
        return {
          state: 'unknown',
          exchangeText: `the Binance withdrawal record with this withdrawOrderId names the address ${row.address}, not the hot wallet`,
        };
      }
      const fee =
        typeof row.transactionFee === 'string' && !typeProblem(row, 'transactionFee', 'string', { tracked })
          ? row.transactionFee
          : null;
      const outcome = statusOutcome(LABEL, STATUS, integerOf(row.status), {
        ...(typeof row.id === 'string' ? { exchangeId: row.id } : {}),
      });
      if (outcome.state === 'failed' && typeof row.info === 'string' && row.info !== '') {
        outcome.reason = row.info;
      }
      if (outcome.state === 'success') {
        outcome.txId = typeof row.txId === 'string' ? row.txId : null;
        outcome.txHash = txHashOf(row.txId);
        if (fee !== null) outcome.fee = fee;
        if (typeof row.amount === 'string' && compareDecimal(row.amount, plan.amount) !== 0) {
          outcome.exchangeAmount = row.amount;
        }
      }
      return outcome;
    },
  };
}
