// Gate withdrawals of USDT to the hot wallet from the spot account (classic mode) or the unified account (the
// unified modes), with a withdraw_order_id (spec Phase C, decision 5). Gate documents no fee mode for
// POST /withdrawals: fundkit sends the amount unchanged and the plan and the card say the fee mode is unverified.
// Mode detection and the available USDT (GET /spot/accounts `available`) are Phase B's.
//
// Sources (read 2026-12-11/12). www.gate.com refuses this machine (HTTP 403), so the endpoint details are read from
// Gate's own SDK documentation generated from the same API specification
// (https://github.com/gateio/gateapi-python/blob/master/docs/WithdrawalApi.md, WalletApi.md, LedgerRecord.md,
// WithdrawalRecord.md, WithdrawStatus.md, CurrencyChain.md), and the error labels from
// https://www.gate.com/docs/developers/apiv4/en/ (read through a fetch service):
// - POST /withdrawals (LedgerRecord): {currency, amount, chain, address, withdraw_order_id ("up to 32 length and can
//   only include 0-9, A-Z, a-z, underscore(_), hyphen(-) or dot(.)")}; the answer is the record with its `id`.
// - GET /wallet/currency_chains: {chain, contract_address, is_disabled, is_withdraw_disabled (int32, "0 means not
//   disabled"), decimal ("Withdrawal precision")}; the answer also carries `withdraw_amount_min` (seen on the public
//   endpoint 2026-12-12), read when present.
// - GET /wallet/withdraw_status: {currency, withdraw_amount_mini ("Minimum withdrawal amount"), withdraw_fix_on_chains
//   ("Fixed withdrawal fee on multiple chains"), withdraw_percent_on_chains ("Percentage withdrawal fee on multiple
//   chains")}.
// - GET /wallet/withdrawals {withdraw_id ("only this specific withdrawal record will be queried"), withdraw_order_id,
//   from, to}: rows {id, txid, block_number, withdraw_order_id, amount, fee, address, fail_reason ("Has a value when
//   status = CANCEL"), status, chain}. Status: "DONE: Completed (block_number > 0 is considered to be truly
//   completed)", CANCEL Canceled, REQUEST, MANUAL, BCODE (a GateCode), EXTPEND, FAIL ("Failure on the chain awaiting
//   confirmation", not final), INVALID ("Invalid order"), VERIFY, PROCES, PEND, DMOVE, REVIEW. INVALID and BCODE are
//   not documented as final or in progress, and any other status is undocumented here: unknown.
// - Error labels: BALANCE_NOT_ENOUGH; ADDRESS_NOT_USED "Address never being used in web console";
//   API_WITHDRAW_DISABLED "API withdrawal operation is disabled temporarily"; WITHDRAWAL_OVER_LIMIT "Withdrawal limit
//   exceeded"; READ_ONLY "API key is read-only"; FORBIDDEN "Account has no permission to request operation";
//   IP_FORBIDDEN "Request IP not in whitelist". Owner's live check 2026-12-12 (spot, BSC): ADDRESS_NOT_USED, then
//   INVALID_PARAM_VALUE with HTTP 400 at the send, and nothing was debited; the parameter labels of PARAMETER_CODES
//   with HTTP 400 are refused and quote Gate's message (follow-up spec v1, decision 2).

import { compareDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import { COIN, contractMatches, integerOf, only, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import { CLOCK_SLACK_MS, errorBody } from '../transfers/common.mjs';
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

const LABEL = 'Gate';
const PERMISSION = 'withdrawal read-write';
const CODES = Object.freeze({
  BALANCE_NOT_ENOUGH: { cause: 'balance', text: 'BALANCE_NOT_ENOUGH: balance not enough' },
  ADDRESS_NOT_USED: {
    cause: 'address',
    text: 'ADDRESS_NOT_USED: Address never being used in web console',
    action:
      'Make one withdrawal to the hot wallet from the Gate website or app first (Gate then allows API withdrawals to it after its waiting period), then prepare again',
  },
  API_WITHDRAW_DISABLED: {
    cause: 'disabled',
    text: 'API_WITHDRAW_DISABLED: API withdrawal operation is disabled temporarily',
  },
  WITHDRAWAL_OVER_LIMIT: { cause: 'limit', text: 'WITHDRAWAL_OVER_LIMIT: Withdrawal limit exceeded' },
  READ_ONLY: { cause: 'permission', text: 'READ_ONLY: API key is read-only', permission: PERMISSION },
  FORBIDDEN: {
    cause: 'permission',
    text: 'FORBIDDEN: Account has no permission to request operation',
    permission: PERMISSION,
  },
  IP_FORBIDDEN: {
    cause: 'permission',
    text: 'IP_FORBIDDEN: Request IP not in whitelist',
    permission: "this server's IP on the key's IP whitelist",
  },
});
// Gate's parameter labels: with HTTP 400 a refusal (follow-up spec v1, decision 2) that quotes Gate's own message;
// with any other HTTP status they stay unknown, as DUPLICATE_REQUEST and ORDER_EXISTS and every other label outside
// CODES do. The HTTP status is `error.httpStatus` (src/transfers/http.mjs).
const PARAMETER_TEXT = 'Gate refused a parameter of the request (HTTP 400)';
const PARAMETER_CODES = Object.freeze({
  INVALID_PARAM_VALUE: { cause: 'other', text: `INVALID_PARAM_VALUE: ${PARAMETER_TEXT}` },
  INVALID_ARGUMENT: { cause: 'other', text: `INVALID_ARGUMENT: ${PARAMETER_TEXT}` },
  INVALID_REQUEST_BODY: { cause: 'other', text: `INVALID_REQUEST_BODY: ${PARAMETER_TEXT}` },
  MISSING_REQUIRED_PARAM: { cause: 'other', text: `MISSING_REQUIRED_PARAM: ${PARAMETER_TEXT}` },
  BAD_REQUEST: { cause: 'other', text: `BAD_REQUEST: ${PARAMETER_TEXT}` },
  INVALID_PROTOCOL: { cause: 'other', text: `INVALID_PROTOCOL: ${PARAMETER_TEXT}` },
});
const STATUS = Object.freeze({
  DONE: ['success', 'DONE: Completed'],
  CANCEL: ['failed', 'CANCEL: Canceled'],
  REQUEST: ['pending', 'REQUEST: Requesting'],
  MANUAL: ['pending', 'MANUAL: Pending manual review'],
  EXTPEND: ['pending', 'EXTPEND: Sent awaiting confirmation'],
  FAIL: ['pending', 'FAIL: Failure on the chain awaiting confirmation'],
  VERIFY: ['pending', 'VERIFY: Verifying'],
  PROCES: ['pending', 'PROCES: Processing'],
  PEND: ['pending', 'PEND: Processing'],
  DMOVE: ['pending', 'DMOVE: pending manual review'],
  REVIEW: ['pending', 'REVIEW: Under review'],
});
const UNIFIED_MODES = ['single_currency', 'multi_currency', 'portfolio'];

export function createGateWithdrawals(client, transfers) {
  const tracked = tracksWireTypes(client);

  function rowOutcome(row) {
    const problem = typeProblem(row, 'status', 'string', { tracked });
    if (problem) return { state: 'unknown', exchangeText: `the Gate withdrawal record status is ${problem}` };
    const outcome = statusOutcome(LABEL, STATUS, row.status, {
      ...(typeof row.id === 'string' ? { exchangeId: row.id } : {}),
    });
    if (outcome.state === 'failed' && typeof row.fail_reason === 'string' && row.fail_reason !== '') {
      outcome.reason = row.fail_reason;
    }
    if (outcome.state === 'success') {
      const block = /^\d+$/.test(String(row.block_number ?? '')) ? BigInt(row.block_number) : 0n;
      if (block <= 0n) {
        return {
          ...outcome,
          state: 'pending',
          exchangeText:
            'DONE, but block_number is not above 0 yet (Gate: "block_number > 0 is considered to be truly completed")',
        };
      }
      outcome.txId = typeof row.txid === 'string' ? row.txid : null;
      outcome.txHash = txHashOf(row.txid);
      if (typeof row.fee === 'string') outcome.fee = row.fee;
    }
    return outcome;
  }

  return {
    exchange: 'gate',
    label: LABEL,
    feeMode: 'unverified',
    feeModeText:
      'Gate does not document whether the fee is added to the amount or taken from it; fundkit sends the amount unchanged',
    whereToCheck: 'the Gate withdrawal records (Assets > Withdrawal records)',
    detect: () => transfers.detect(),
    source: (context) =>
      UNIFIED_MODES.includes(context.mode)
        ? { account: 'unified', label: 'Unified' }
        : { account: 'spot', label: 'Spot' },
    available: (context) => transfers.depositAvailable(context),
    clientIdFor: (withdrawalId) => withdrawalId.slice(3),

    async config(network) {
      const id = network.ids.gate;
      const row = only(
        rowsOf(await client.publicWalletGetCurrencyChains({ currency: COIN }), 'the Gate USDT chains').filter(
          (entry) => entry.chain === id,
        ),
        `Gate USDT chain ${id}`,
      );
      if (!contractMatches(network, row, 'contract_address', { tracked })) {
        throw hold('CONTRACT_MISMATCH', `Gate ${id} USDT contract is not ${network.usdt} (${network.label})`);
      }
      for (const flag of ['is_withdraw_disabled', 'is_disabled']) {
        const problem = typeProblem(row, flag, 'integer', { tracked, optional: flag === 'is_disabled' });
        if (problem || (row[flag] !== undefined && ![0, 1].includes(integerOf(row[flag])))) {
          throw configUnreadable(LABEL, network, flag, problem ?? JSON.stringify(row[flag]));
        }
      }
      const status = only(
        rowsOf(
          await client.privateWalletGetWithdrawStatus({ currency: COIN }),
          'the Gate withdraw status',
        ).filter((entry) => entry.currency === COIN),
        'USDT entry in the Gate withdraw status',
      );
      const fixed = status.withdraw_fix_on_chains;
      const percent = status.withdraw_percent_on_chains;
      if (fixed === null || typeof fixed !== 'object' || !Object.hasOwn(fixed, id)) {
        throw hold(
          'WITHDRAW_FEE_UNREADABLE',
          `Gate's withdraw_fix_on_chains names no fee for ${id}, so fundkit cannot tell what the withdrawal costs. Nothing was withdrawn.`,
        );
      }
      const fee = fixedFee(
        LABEL,
        network,
        fixed,
        id,
        `withdraw_fix_on_chains.${id}`,
        [
          {
            row: percent && typeof percent === 'object' ? percent : {},
            key: id,
            field: `withdraw_percent_on_chains.${id}`,
          },
        ],
        { tracked },
      );
      let minimum = configDecimal(LABEL, network, status, 'withdraw_amount_mini', 'withdraw_amount_mini', {
        tracked,
      });
      let minimumField = 'withdraw_status withdraw_amount_mini';
      if (row.withdraw_amount_min !== undefined) {
        const chainMinimum = configDecimal(
          LABEL,
          network,
          row,
          'withdraw_amount_min',
          'withdraw_amount_min',
          {
            tracked,
          },
        );
        if (compareDecimal(chainMinimum, minimum) > 0) {
          minimum = chainMinimum;
          minimumField = 'currency_chains withdraw_amount_min';
        }
      }
      const disabled = integerOf(row.is_withdraw_disabled) === 1 || integerOf(row.is_disabled) === 1;
      return {
        chain: id,
        enabled: !disabled,
        reason: `Gate has USDT withdrawals on ${network.label} disabled now (is_withdraw_disabled or is_disabled 1)`,
        fee,
        feeField: `withdraw_fix_on_chains.${id}`,
        minimum,
        minimumField,
        precision: precisionDigits(LABEL, network, row, 'decimal', 'decimal', { tracked }),
        readAt: new Date().toISOString(),
      };
    },

    async send(record) {
      const { plan } = record;
      let answer;
      try {
        answer = await client.privateWithdrawalsPostWithdrawals({
          currency: COIN,
          amount: plan.amount,
          chain: plan.network.exchangeChain,
          address: plan.hotWallet,
          withdraw_order_id: record.clientId,
        });
      } catch (error) {
        const label = errorCode(error, 'label');
        if (label === null || !Object.hasOwn(PARAMETER_CODES, label) || error?.httpStatus !== 400) {
          return failedSend(LABEL, label, CODES, error);
        }
        const outcome = failedSend(LABEL, label, PARAMETER_CODES, error);
        const message = errorBody(error)?.message;
        if (typeof message !== 'string' || message === '') return outcome;
        return { ...outcome, exchangeText: `${outcome.exchangeText}; Gate says "${message}"` };
      }
      if (typeof answer?.id !== 'string' || answer.id === '') {
        return { state: 'unknown', exchangeText: 'the Gate answer carries no withdrawal id' };
      }
      return {
        state: 'pending',
        exchangeId: answer.id,
        exchangeText: `Gate accepted the withdrawal (id ${answer.id})`,
      };
    },

    /** By the withdrawal id when the answer gave one; otherwise by withdraw_order_id (decision 5). */
    async resolve(record) {
      const { plan } = record;
      const id = record.outcome?.exchangeId;
      const start = Math.floor((Date.parse(record.journaledAt) - CLOCK_SLACK_MS) / 1000);
      const params = id
        ? { withdraw_id: id }
        : {
            currency: COIN,
            withdraw_order_id: record.clientId,
            from: start,
            to: Math.floor(Date.now() / 1000),
          };
      const own = rowsOf(
        await client.privateWalletGetWithdrawals(params),
        'the Gate withdrawal records',
      ).filter((row) => (id ? row.id === id : row.withdraw_order_id === record.clientId));
      if (own.length !== 1) {
        return {
          state: 'unknown',
          notListed: own.length === 0,
          ...(id ? { exchangeId: id } : {}),
          exchangeText:
            own.length === 0
              ? `the Gate withdrawal records list no withdrawal ${id ? `with id ${id}` : `with withdraw_order_id ${record.clientId}`} yet`
              : `the Gate withdrawal records list ${own.length} withdrawals with withdraw_order_id ${record.clientId}`,
        };
      }
      const [row] = own;
      if (typeof row.address === 'string' && !sameAddress(row.address, plan.hotWallet)) {
        return {
          state: 'unknown',
          exchangeText: `the Gate withdrawal record names the address ${row.address}, not the hot wallet`,
        };
      }
      return rowOutcome(row);
    },
  };
}
