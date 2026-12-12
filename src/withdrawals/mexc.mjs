// MEXC withdrawals of USDT from the spot account (`SPOT`) to the hot wallet with a withdrawOrderId (spec Phase C,
// decisions 3 and 5). MEXC documents no fee mode; the owner's live check on 2026-12-12 (6 USDT requested, 6 debited,
// 5.95 arrived on Arbitrum One; 1 requested, 1 debited, 0.99 arrived on BNB Smart Chain) showed that it takes the fee
// from the amount sent. So the fee mode is `deducted`: fundkit sends amount + fee (the plan's debit) so that the amount
// arrives; the minimum and the decimal places are decided on that figure, and any fee change after the card holds
// (WITHDRAW_FEE_CHANGED). A record journaled with the fee mode `unverified` sends its amount unchanged. The account
// has one mode (Phase B).
//
// Source (read 2026-12-11/12): https://mexcdevelop.github.io/apidocs/spot_v3_en/ (MEXC Spot V3, "Wallet Endpoints";
// the same documentation is published at https://www.mexc.com/api-docs/spot-v3/):
// - "Withdraw(new)" POST /api/v3/capital/withdraw (Permission: SPOT_WITHDRAW_WRITE) {coin, withdrawOrderId, netWork
//   ("Can get netWork via ... /api/v3/capital/config/getall"), address, amount}; answer {id}.
// - "Query the currency information" GET /api/v3/capital/config/getall: networkList[] {netWork, withdrawEnable,
//   withdrawFee, withdrawMin, withdrawIntegerMultiple, contract}. https://www.mexc.com/api-docs/spot-v3/wallet-endpoints/
//   query-the-currency-information calls withdrawIntegerMultiple "Withdraw amount increment" and shows it as the JSON
//   string "18" (with withdrawMin "1"); the older page above shows null. Observed live 2026-12-12: "18" on BSC, "6" on
//   Arbitrum One (USDT's decimals there; amount 6 on Arbitrum was withdrawn and arrived). fundkit reads it as a count
//   of decimal places, not a step (the lead's decision, repair round 1 of PR #7): the amount keeps at most that many
//   decimal places and at most the token's decimals; absent or null, only the token's decimals apply; anything but a
//   JSON string of decimal digits is WITHDRAW_CONFIG_UNREADABLE.
// - "Withdraw History (supporting network)" GET /api/v3/capital/withdraw/history {coin, startTime, endTime ("can
//   query 90 days data at most"; "the default timestamp of 'startTime' and 'endTime' does not exceed 7 days"),
//   limit}; rows {id, withdrawOrderId, address, amount, status ("1:APPLY,2:AUDITING,3:WAIT,4:PROCESSING,
//   5:WAIT_PACKAGING,6:WAIT_CONFIRM,7:SUCCESS,8:FAILED,9:CANCEL,10:MANUAL"), transactionFee, txId, transHash}. The
//   history takes no filter by id, so the rows are matched by withdrawOrderId here.
// - Error codes: 10096 "amount decimal places is too long"; 10097 "amount is error"; 10101 "Insufficient balance";
//   10212 "This withdrawal address is not on the commonly used address list or has been invalidated"; 10265 "Due to
//   risk control, withdrawal is unavailable, please try again later"; 700006 "IP non white list"; 700007 "No
//   permission to access the endpoint". "HTTP 5XX ... the execution status is UNKNOWN and could have been a success."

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
  precisionDigits,
  sameAddress,
  statusOutcome,
  txHashOf,
} from './common.mjs';
import { amountSent } from './plan.mjs';

const LABEL = 'MEXC';
const CODES = Object.freeze({
  10101: { cause: 'balance', text: 'Insufficient balance' },
  10096: { cause: 'precision', text: 'amount decimal places is too long' },
  10097: { cause: 'other', text: 'amount is error' },
  10212: {
    cause: 'address',
    text: 'This withdrawal address is not on the commonly used address list or has been invalidated',
    action: 'Add the hot wallet to the MEXC withdrawal address list for this network, then prepare again',
  },
  10265: {
    cause: 'disabled',
    text: 'Due to risk control, withdrawal is unavailable, please try again later',
  },
  700006: {
    cause: 'permission',
    text: 'IP non white list',
    permission: "this server's IP on the key's IP whitelist",
  },
  700007: {
    cause: 'permission',
    text: 'No permission to access the endpoint',
    permission: 'SPOT_WITHDRAW_WRITE',
  },
});
const STATUS = Object.freeze({
  1: ['pending', '1: APPLY'],
  2: ['pending', '2: AUDITING'],
  3: ['pending', '3: WAIT'],
  4: ['pending', '4: PROCESSING'],
  5: ['pending', '5: WAIT_PACKAGING'],
  6: ['pending', '6: WAIT_CONFIRM'],
  10: ['pending', '10: MANUAL'],
  7: ['success', '7: SUCCESS'],
  8: ['failed', '8: FAILED'],
  9: ['failed', '9: CANCEL'],
});
const WEEK_MS = 7 * 24 * 60 * 60_000;

export function createMexcWithdrawals(client, transfers) {
  const tracked = tracksWireTypes(client);

  return {
    exchange: 'mexc',
    label: LABEL,
    feeMode: 'deducted',
    feeModeText:
      'MEXC takes the fee from the amount sent (observed live on 2026-12-12); fundkit sends the amount plus the fee, so that the amount arrives',
    whereToCheck: 'the MEXC withdrawal history (Wallets > Withdrawal history)',
    detect: () => transfers.detect(),
    source: () => ({ account: 'SPOT', label: 'Spot' }),
    available: (context) => transfers.depositAvailable(context),
    clientIdFor: (withdrawalId) => withdrawalId.slice(3),

    async config(network) {
      const coin = only(
        rowsOf(await client.spotPrivateGetCapitalConfigGetall(), 'the MEXC currency information').filter(
          (entry) => entry.coin === COIN,
        ),
        'USDT entry in the MEXC currency information',
      );
      const id = network.ids.mexc;
      const row = only(
        rowsOf(coin.networkList, 'the MEXC USDT networkList').filter((entry) => entry.netWork === id),
        `MEXC USDT netWork ${id}`,
      );
      if (!contractMatches(network, row, 'contract', { tracked })) {
        throw hold('CONTRACT_MISMATCH', `MEXC ${id} USDT contract is not ${network.usdt} (${network.label})`);
      }
      if (
        typeof row.withdrawEnable !== 'boolean' ||
        typeProblem(row, 'withdrawEnable', 'boolean', { tracked })
      ) {
        throw configUnreadable(LABEL, network, 'withdrawEnable', JSON.stringify(row.withdrawEnable ?? null));
      }
      // withdrawIntegerMultiple is a count of decimal places, not an amount step (header comment); absent or null:
      // only the token's decimals apply. The plan's precision is the number of decimal places that applies.
      const places =
        row.withdrawIntegerMultiple === null || row.withdrawIntegerMultiple === undefined
          ? network.decimals
          : precisionDigits(LABEL, network, row, 'withdrawIntegerMultiple', 'withdrawIntegerMultiple', {
              tracked,
            });
      return {
        chain: id,
        enabled: row.withdrawEnable,
        reason: `MEXC has USDT withdrawals on ${network.label} disabled now (withdrawEnable false)`,
        fee: fixedFee(LABEL, network, row, 'withdrawFee', 'withdrawFee', [], { tracked }),
        feeField: 'networkList withdrawFee',
        minimum: configDecimal(LABEL, network, row, 'withdrawMin', 'withdrawMin', { tracked }),
        minimumField: 'networkList withdrawMin',
        precision: Math.min(places, network.decimals),
        readAt: new Date().toISOString(),
      };
    },

    async send(record) {
      const { plan } = record;
      let answer;
      try {
        answer = await client.spotPrivatePostCapitalWithdraw({
          coin: COIN,
          address: plan.hotWallet,
          amount: amountSent(plan),
          netWork: plan.network.exchangeChain,
          withdrawOrderId: record.clientId,
        });
      } catch (error) {
        return failedSend(LABEL, errorCode(error), CODES, error);
      }
      if (typeof answer?.id !== 'string' || answer.id === '') {
        return { state: 'unknown', exchangeText: 'the MEXC answer carries no withdrawal id' };
      }
      return {
        state: 'pending',
        exchangeId: answer.id,
        exchangeText: `MEXC accepted the withdrawal (id ${answer.id})`,
      };
    },

    /** The history row with this withdrawal's withdrawOrderId (decision 5). */
    async resolve(record) {
      const { plan } = record;
      const start = Date.parse(record.journaledAt) - CLOCK_SLACK_MS;
      const rows = rowsOf(
        await client.spotPrivateGetCapitalWithdrawHistory({
          coin: COIN,
          startTime: start,
          endTime: Math.min(Date.now(), start + WEEK_MS - CLOCK_SLACK_MS),
          limit: 1000,
        }),
        'the MEXC withdrawal history',
      );
      const own = rows.filter((row) => row.withdrawOrderId === record.clientId);
      if (own.length !== 1) {
        return {
          state: 'unknown',
          notListed: own.length === 0,
          exchangeText:
            own.length === 0
              ? `the MEXC withdrawal history lists no withdrawal with withdrawOrderId ${record.clientId} yet`
              : `the MEXC withdrawal history lists ${own.length} withdrawals with withdrawOrderId ${record.clientId}`,
        };
      }
      const [row] = own;
      requireType(row, 'status', 'integer', { tracked, what: 'the MEXC withdrawal record' });
      if (typeof row.address === 'string' && !sameAddress(row.address, plan.hotWallet)) {
        return {
          state: 'unknown',
          exchangeText: `the MEXC withdrawal record names the address ${row.address}, not the hot wallet`,
        };
      }
      const outcome = statusOutcome(LABEL, STATUS, integerOf(row.status), {
        ...(typeof row.id === 'string' ? { exchangeId: row.id } : {}),
      });
      if (outcome.state === 'success') {
        // transHash is the transaction hash; txId may carry an output suffix (":0", seen on MEXC deposits).
        const txId = typeof row.txId === 'string' ? row.txId.replace(/:\d+$/, '') : null;
        outcome.txId = typeof row.transHash === 'string' && row.transHash !== '' ? row.transHash : txId;
        outcome.txHash = txHashOf(row.transHash) ?? txHashOf(txId);
        if (typeof row.transactionFee === 'string') outcome.fee = row.transactionFee;
      }
      return outcome;
    },
  };
}
