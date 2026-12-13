// Bitget withdrawals of USDT on chain (`transferType=on_chain`) to the hot wallet with a clientOid: from spot in the
// Classic account (v2), from the funding account in the unified trading account (v3, `accountType=funding`) (spec
// Phase C, decision 5). Bitget documents no fee mode for `size`; the owner's live check on 2026-12-12 (Classic, spot,
// BEP20: 5 USDT requested and debited, 4.99 arrived, the record's fee "-0.01") showed that it takes the fee from the
// size. So the fee mode is `deducted` (follow-up spec v1, decision 5): fundkit sends amount + fee (the plan's debit)
// so that the amount arrives; the minimum and the precision are decided on that figure, and any fee change after the
// card holds (WITHDRAW_FEE_CHANGED). A record journaled with the fee mode `unverified` (build 283d137 and earlier)
// sends its amount unchanged. The record's fee is reported without its leading minus, by string handling only.
// Mode detection and the available USDT are Phase B's.
//
// Sources (read 2026-12-11/12):
// - https://www.bitget.com/docs/catalog/classic-spot-account/classic-spot-account: POST /api/v2/spot/wallet/withdrawal
//   ("the address needs to be added in the address book on web") {coin, transferType (on_chain), address, chain,
//   size, clientOid}; answer data {orderId, clientOid}. GET /api/v2/spot/wallet/withdrawal-records {startTime,
//   endTime (required), clientOid ("queries this order directly"), orderId}: rows {orderId, tradeId ("when dest is
//   on_chain, it's the on chain hash value"), clientOid, size, fee, status ("pending ... / fail:Failed /
//   success:Successful"), toAddress, chain}.
// - https://www.bitget.com/docs/catalog/account/deposit-withdrawal: POST /api/v3/account/withdrawal ("Permission:
//   UTA withdrawal") {coin, transferType, address, size, chain, clientOid, accountType (funding)}; GET
//   /api/v3/account/withdrawal-records {startTime, endTime (required), orderId, clientOid}: rows {orderId, clientOid,
//   recordId ("If dest is on_chain, it is the on-chain hash value"), size, status (pending, success, fail), toAddress,
//   chain, fee}.
// - Get Coin Info, GET /api/v2/spot/public/coins (field shapes as the public endpoint answered on 2026-12-12):
//   chains[] {chain, withdrawable ("true"/"false"), withdrawFee, extraWithdrawFee, minWithdrawAmount, contractAddress,
//   withdrawStep, withdrawMinScale}, all strings.
// - https://www.bitget.com/docs/classic/error-code/restapi and https://www.bitget.com/docs/uta/error-code/restapi:
//   11000 and 47003 "withdraw address is not in addressBook"; 70217 "The whitelist is turned on, withdraw address is
//   not in addressBook"; 40938 "Your account can only withdraw to addresses in the address book."; 13212 "A single
//   withdrawal exceeds the maximum limit"; 22010 "Please bind ip whitelist address"; 40014 "Incorrect permissions";
//   40018 "Invalid IP"; 40038 "The current ip is not in the apikey ip whitelist"; 40052 "Security settings have been
//   modified for this account. For the safety of your account, withdrawals are prohibited within 24 hours"; 42015
//   and 43126 the currency does not support withdrawals; 43012 "Insufficient balance"; 45002 "Insufficient asset";
//   43112 "The amount of coins withdrawn is less than the handling fee"; 43114 "Withdrawal is less than the minimum
//   withdrawal count"; 43124 "withdraw step is error"; 43125 "No more than 8 decimal places"; 70208 "can not deposit
//   or withdrawal, please wait."; 70213 daily limit; 70219 monthly limit.

import { hold } from '../errors.mjs';
import { COIN, contractMatches, only, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import { CLOCK_SLACK_MS, isZero } from '../transfers/common.mjs';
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

const LABEL = 'Bitget';

/** The record's fee as a decimal string without its leading minus ("-0.01" is "0.01"); any other text as it is. */
function feeText(fee) {
  return /^-\d+(?:\.\d+)?$/.test(fee) ? fee.slice(1) : fee;
}
const ADDRESS_ACTION =
  'Add the hot wallet to the Bitget withdrawal address book for this chain on the website, then prepare again';
const IP = "this server's IP on the key's IP whitelist";

function codes(permission) {
  return Object.freeze({
    43012: { cause: 'balance', text: 'Insufficient balance' },
    45002: { cause: 'balance', text: 'Insufficient asset' },
    43114: { cause: 'minimum', text: 'Withdrawal is less than the minimum withdrawal count' },
    43112: { cause: 'minimum', text: 'The amount of coins withdrawn is less than the handling fee' },
    43125: { cause: 'precision', text: 'No more than 8 decimal places' },
    43124: { cause: 'precision', text: 'withdraw step is error' },
    42015: { cause: 'disabled', text: 'The current currency does not support withdrawal' },
    43126: { cause: 'disabled', text: 'This currency does not support withdrawals' },
    70208: { cause: 'disabled', text: 'can not deposit or withdrawal, please wait.' },
    11000: { cause: 'address', text: 'withdraw address is not in addressBook', action: ADDRESS_ACTION },
    47003: { cause: 'address', text: 'Withdraw address is not in addressBook', action: ADDRESS_ACTION },
    70217: {
      cause: 'address',
      text: 'The whitelist is turned on, withdraw address is not in addressBook',
      action: ADDRESS_ACTION,
    },
    40938: {
      cause: 'address',
      text: 'Your account can only withdraw to addresses in the address book.',
      action: ADDRESS_ACTION,
    },
    40014: { cause: 'permission', text: 'Incorrect permissions', permission },
    40018: { cause: 'permission', text: 'Invalid IP', permission: IP },
    40038: { cause: 'permission', text: 'The current ip is not in the apikey ip whitelist', permission: IP },
    22010: { cause: 'permission', text: 'Please bind ip whitelist address', permission: IP },
    13212: { cause: 'limit', text: 'A single withdrawal exceeds the maximum limit' },
    70213: { cause: 'limit', text: 'The withdrawal amount exceeds the daily limit' },
    70219: { cause: 'limit', text: 'Withdrawal exceeds monthly limit' },
    40052: {
      cause: 'locked',
      text: 'Security settings have been modified for this account. For the safety of your account, withdrawals are prohibited within 24 hours',
    },
  });
}
const CLASSIC_CODES = codes('Withdraw');
const UTA_CODES = codes('UTA withdrawal');
const STATUS = Object.freeze({
  pending: ['pending', 'pending'],
  success: ['success', 'success'],
  fail: ['failed', 'fail'],
});

export function createBitgetWithdrawals(client, transfers) {
  const tracked = tracksWireTypes(client);

  function dataOf(answer, what) {
    if (answer?.code !== '00000') {
      throw hold('BAD_RESPONSE', `Bitget ${what} answered code ${JSON.stringify(answer?.code ?? null)}`);
    }
    return answer.data;
  }

  return {
    exchange: 'bitget',
    label: LABEL,
    feeMode: 'deducted',
    feeModeText:
      'Bitget takes the fee from the amount sent (observed live on 2026-12-12); fundkit sends the amount plus the fee, so that the amount arrives',
    whereToCheck: 'the Bitget withdrawal records (Assets > History > Withdrawals)',
    detect: () => transfers.detect(),
    source: (context) =>
      context.mode === 'uta' ? { account: 'funding', label: 'Funding' } : { account: 'spot', label: 'Spot' },
    available: (context) => transfers.depositAvailable(context),
    clientIdFor: (withdrawalId) => withdrawalId.slice(3),

    async config(network) {
      const coin = only(
        rowsOf(
          dataOf(await client.publicSpotGetV2SpotPublicCoins({ coin: COIN }), 'coins'),
          'the Bitget coins',
        ).filter((entry) => entry.coin === COIN),
        'USDT entry in the Bitget coins',
      );
      const id = network.ids.bitget;
      const row = only(
        rowsOf(coin.chains, 'the Bitget USDT chains').filter((entry) => entry.chain === id),
        `Bitget USDT chain ${id}`,
      );
      if (!contractMatches(network, row, 'contractAddress', { tracked })) {
        throw hold(
          'CONTRACT_MISMATCH',
          `Bitget ${id} USDT contract is not ${network.usdt} (${network.label})`,
        );
      }
      const flag = typeProblem(row, 'withdrawable', 'string', { tracked });
      if (flag || !['true', 'false'].includes(row.withdrawable)) {
        throw configUnreadable(LABEL, network, 'withdrawable', flag ?? JSON.stringify(row.withdrawable));
      }
      const step =
        row.withdrawStep === undefined
          ? null
          : configDecimal(LABEL, network, row, 'withdrawStep', 'withdrawStep', { tracked });
      return {
        chain: id,
        enabled: row.withdrawable === 'true',
        reason: `Bitget has USDT withdrawals on ${network.label} closed now (withdrawable "false")`,
        fee: fixedFee(
          LABEL,
          network,
          row,
          'withdrawFee',
          'withdrawFee',
          [{ row, key: 'extraWithdrawFee', field: 'extraWithdrawFee' }],
          { tracked },
        ),
        feeField: 'chains withdrawFee',
        minimum: configDecimal(LABEL, network, row, 'minWithdrawAmount', 'minWithdrawAmount', { tracked }),
        minimumField: 'chains minWithdrawAmount',
        precision: precisionDigits(LABEL, network, row, 'withdrawMinScale', 'withdrawMinScale', { tracked }),
        ...(step !== null && !isZero(step) ? { step, stepField: 'withdrawStep' } : {}),
        readAt: new Date().toISOString(),
      };
    },

    async send(record, context) {
      const { plan } = record;
      const uta = context.mode === 'uta';
      const params = {
        coin: COIN,
        transferType: 'on_chain',
        address: plan.hotWallet,
        chain: plan.network.exchangeChain,
        size: amountSent(plan),
        clientOid: record.clientId,
        ...(uta ? { accountType: 'funding' } : {}),
      };
      let answer;
      try {
        answer = uta
          ? await client.privateUtaPostV3AccountWithdrawal(params)
          : await client.privateSpotPostV2SpotWalletWithdrawal(params);
      } catch (error) {
        return failedSend(LABEL, errorCode(error), uta ? UTA_CODES : CLASSIC_CODES, error);
      }
      const orderId = answer?.code === '00000' ? answer.data?.orderId : undefined;
      if (typeof orderId !== 'string' || orderId === '') {
        return { state: 'unknown', exchangeText: 'the Bitget answer carries no orderId' };
      }
      return {
        state: 'pending',
        exchangeId: orderId,
        exchangeText: `Bitget accepted the withdrawal (orderId ${orderId})`,
      };
    },

    /** The withdrawal record with this withdrawal's clientOid (decision 5). */
    async resolve(record) {
      const { plan } = record;
      const uta = plan.mode === 'uta';
      const params = {
        clientOid: record.clientId,
        startTime: String(Date.parse(record.journaledAt) - CLOCK_SLACK_MS),
        endTime: String(Date.now()),
      };
      const rows = rowsOf(
        dataOf(
          uta
            ? await client.privateUtaGetV3AccountWithdrawalRecords(params)
            : await client.privateSpotGetV2SpotWalletWithdrawalRecords(params),
          'withdrawal records',
        ),
        'the Bitget withdrawal records',
      );
      const own = rows.filter((row) => row.clientOid === record.clientId);
      if (own.length !== 1) {
        return {
          state: 'unknown',
          notListed: own.length === 0,
          exchangeText:
            own.length === 0
              ? `the Bitget withdrawal records list no withdrawal with clientOid ${record.clientId} yet`
              : `the Bitget withdrawal records list ${own.length} withdrawals with clientOid ${record.clientId}`,
        };
      }
      const [row] = own;
      const problem = typeProblem(row, 'status', 'string', { tracked });
      if (problem) {
        return { state: 'unknown', exchangeText: `the Bitget withdrawal record status is ${problem}` };
      }
      if (typeof row.toAddress === 'string' && !sameAddress(row.toAddress, plan.hotWallet)) {
        return {
          state: 'unknown',
          exchangeText: `the Bitget withdrawal record names the address ${row.toAddress}, not the hot wallet`,
        };
      }
      const outcome = statusOutcome(LABEL, STATUS, row.status, {
        ...(typeof row.orderId === 'string' ? { exchangeId: row.orderId } : {}),
      });
      if (outcome.state === 'success') {
        const hash = uta ? row.recordId : row.tradeId;
        outcome.txId = typeof hash === 'string' ? hash : null;
        outcome.txHash = txHashOf(hash);
        if (typeof row.fee === 'string') outcome.fee = feeText(row.fee);
      }
      return outcome;
    },
  };
}
