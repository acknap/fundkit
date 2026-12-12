// WhiteBIT withdrawals of USDT from the main balance to the hot wallet through /withdraw-pay (the fee on top), with
// the withdrawal id as uniqueId and the network named (USDT's default is ERC20) (spec Phase C, decision 5). The
// account has one mode (Phase B); the available USDT is Phase B's (main_balance less pending_deposit_amount).
//
// Sources (read 2026-12-11/12), https://docs.whitebit.com/:
// - api-reference/account-wallet/create-withdraw-request-with-specific-amount: POST
//   /api/v4/main-account/withdraw-pay: "amount that is specified will not include fee"; "the receiver receives 100
//   USD, and the balance decreases by 100 USD plus the fee". Request as /withdraw {ticker, amount, address, uniqueId,
//   network}. 201 with `[]`: "Validation succeeded and withdraw creation process is started. Check the request
//   status by uniqueId". 400: request-shape errors "always carry code: 0" (a duplicate uniqueId among them); 412: 2FA
//   not enabled; 422 codes: 1 currency is not withdrawable, 2 address invalid, 3 and 4 amount too small, 5 not enough
//   balance, 6 amount at most the fee, 7 amount should be integer, 8 target amount without fee zero, 9 "address is
//   unavailable (occurs for withdraws to own address)", 20 amount not withdrawable yet.
// - api-reference/account-wallet/create-withdraw-request: "Generate a NEW uniqueId for each withdrawal request";
//   "If the network parameter is omitted, the default network is used (typically ERC20 for USDT)".
// - api-reference/account-wallet/get-deposit-withdraw-history: POST /api/v4/main-account/history
//   {transactionMethod (2 withdraws), ticker, unique_id, limit, offset}: records {address, unique_id, createdAt
//   (seconds), amount, fee, status, network, transactionHash}. Withdraw status codes: Pending 1, 2, 6, 10-17;
//   Successful 3, 7; Canceled 4 "(final; the amount returns to the balance)"; Unconfirmed by user 5; AML frozen 21;
//   AML wait 26 "Not final"; Partially successful 18.
// - The name of the history's id field (filter and row) is disputed among WhiteBIT's own sources (spec version 2,
//   decision 5): `unique_id` on the documentation site above (its OpenAPI document openapi/private/main_api_v4.yaml,
//   read 2026-12-12, last modified 2026-12-11; the name came from a bulk rename in the `docs` repository on
//   2026-03-18), `uniqueId` in https://github.com/whitebit-exchange/api-docs at commit
//   fc217867a35de12118319c1ced7b1ae126b328e8 (pages/private/http-main-v4.mdx lines 1092 and 1152: `"uniqueId": null,
//   // unique Id of deposit`), in WhiteBIT's Go SDK (module/account/main_account/history.go:20 and :47) and in ccxt
//   4.5.95 (ts/src/whitebit.ts:3228, `this.safeString (transaction, 'uniqueId')`). In the owner's live check on
//   2026-12-12 a withdrawal that arrived on chain was never matched by `row.unique_id` over 12 filtered reads. No
//   source says what WhiteBIT does with a request field it does not know, so no request carries `uniqueId`: fundkit
//   reads with the documented `unique_id` filter, matches a row by either field, and when that answer lists no row
//   with the id it reads once more without an id filter (the newest 100 USDT withdrawals).
// - api-reference/market-data/asset-status-list: GET /api/v4/public/assets: USDT {can_withdraw, networks.withdraws,
//   limits.withdraw[network].min, min_withdraw, currency_precision}.
// - api-reference/market-data/fee: GET /api/v4/public/fee: per asset {is_withdrawal, is_api_withdrawal, withdraw
//   {fixed, flex (null, or {percent, min_fee, max_fee})}}; a multi-network asset is keyed "USDT (BEP20)" (as the
//   endpoint answered on 2026-12-12). The private POST /api/v4/main-account/fee does not document how it tells the
//   networks of one ticker apart, so the public endpoint is read.
// - https://docs.whitebit.com/llms-full.txt: "403 — insufficient permissions (verify API key permissions)".

import { hold } from '../errors.mjs';
import { COIN, integerOf, requireType, rowsOf, typeProblem } from '../venues/common.mjs';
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

const LABEL = 'WhiteBIT';
const PERMISSION = 'endpoint access to /api/v4/main-account/withdraw-pay (and /api/v4/main-account/history)';
/** 422 codes of /withdraw-pay. */
const CODES = Object.freeze({
  1: { cause: 'disabled', text: 'currency is not withdrawable' },
  2: { cause: 'other', text: 'specified address is invalid' },
  3: { cause: 'minimum', text: 'amount is too small' },
  4: { cause: 'minimum', text: 'amount is too small for the payment system' },
  5: { cause: 'balance', text: 'not enough balance' },
  6: { cause: 'minimum', text: 'amount is less than or equals fee' },
  7: { cause: 'precision', text: 'amount should be integer' },
  8: { cause: 'minimum', text: 'target withdraw amount without fee equals zero' },
  9: {
    cause: 'address',
    text: 'address is unavailable (occurs for withdraws to own address)',
    action:
      'WhiteBIT does not withdraw to this address; check that the hot wallet is not a WhiteBIT address of the account',
  },
  20: {
    cause: 'balance',
    text: 'the amount is not withdrawable yet (deposits credited before full network confirmation)',
  },
});
const STATUS = Object.freeze({
  1: ['pending', '1: Pending'],
  2: ['pending', '2: Pending'],
  6: ['pending', '6: Pending'],
  ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [10 + i, ['pending', `${10 + i}: Pending`]])),
  5: ['pending', '5: Unconfirmed by user (confirm the withdrawal on WhiteBIT)'],
  26: ['pending', '26: AML wait'],
  3: ['success', '3: Successful'],
  7: ['success', '7: Successful'],
  4: ['failed', '4: Canceled', true],
});

export function createWhitebitWithdrawals(client, transfers) {
  const tracked = tracksWireTypes(client);

  return {
    exchange: 'whitebit',
    label: LABEL,
    feeMode: 'on_top',
    feeModeText: '/withdraw-pay: the amount is what arrives and WhiteBIT debits the fee on top',
    whereToCheck: 'the WhiteBIT withdrawal history (Wallet > History > Withdrawals)',
    detect: () => transfers.detect(),
    source: () => ({ account: 'main', label: 'Main' }),
    available: (context) => transfers.depositAvailable(context),
    clientIdFor: (withdrawalId) => withdrawalId,

    async config(network) {
      const id = network.ids.whitebit;
      const assets = await client.v4PublicGetAssets();
      const asset = assets?.[COIN];
      if (asset === null || typeof asset !== 'object') {
        throw hold('BAD_RESPONSE', 'the WhiteBIT asset list has no USDT');
      }
      const withdraws = asset.networks?.withdraws;
      if (!Array.isArray(withdraws)) throw configUnreadable(LABEL, network, 'networks.withdraws', 'missing');
      if (!withdraws.includes(id)) {
        throw hold('NETWORK_NOT_LISTED', `WhiteBIT lists no USDT withdrawals on ${id}`);
      }
      if (
        typeof asset.can_withdraw !== 'boolean' ||
        typeProblem(asset, 'can_withdraw', 'boolean', { tracked })
      ) {
        throw configUnreadable(LABEL, network, 'can_withdraw', JSON.stringify(asset.can_withdraw ?? null));
      }
      const limit = asset.limits?.withdraw?.[id];
      const minimum =
        limit && typeof limit === 'object'
          ? configDecimal(LABEL, network, limit, 'min', `limits.withdraw.${id}.min`, { tracked })
          : configDecimal(LABEL, network, asset, 'min_withdraw', 'min_withdraw', { tracked });
      const fees = await client.v4PublicGetFee();
      const entry = fees?.[`${COIN} (${id})`];
      if (
        entry === null ||
        typeof entry !== 'object' ||
        entry.withdraw === null ||
        typeof entry.withdraw !== 'object'
      ) {
        throw hold(
          'WITHDRAW_FEE_UNREADABLE',
          `WhiteBIT publishes no withdrawal fee for "USDT (${id})", so fundkit cannot tell what the withdrawal costs. Nothing was withdrawn.`,
        );
      }
      if (entry.withdraw.flex !== null && entry.withdraw.flex !== undefined) {
        throw hold(
          'WITHDRAW_FEE_UNREADABLE',
          `WhiteBIT's withdrawal fee for USDT on ${network.label} has a flex part (${JSON.stringify(entry.withdraw.flex)}), not one fixed figure, so fundkit cannot tell what the withdrawal costs. Nothing was withdrawn.`,
        );
      }
      if (
        typeof entry.is_api_withdrawal !== 'boolean' ||
        typeProblem(entry, 'is_api_withdrawal', 'boolean', { tracked })
      ) {
        throw configUnreadable(
          LABEL,
          network,
          'is_api_withdrawal',
          JSON.stringify(entry.is_api_withdrawal ?? null),
        );
      }
      return {
        chain: id,
        enabled: asset.can_withdraw && entry.is_api_withdrawal,
        reason: `WhiteBIT has USDT API withdrawals on ${network.label} closed now (can_withdraw or is_api_withdrawal false)`,
        fee: fixedFee(LABEL, network, entry.withdraw, 'fixed', 'withdraw.fixed', [], { tracked }),
        feeField: `public fee "USDT (${id})" withdraw.fixed`,
        minimum,
        minimumField: limit ? `assets limits.withdraw.${id}.min` : 'assets min_withdraw',
        precision: precisionDigits(LABEL, network, asset, 'currency_precision', 'currency_precision', {
          documented: 'integer',
          tracked,
        }),
        readAt: new Date().toISOString(),
      };
    },

    async send(record) {
      const { plan } = record;
      try {
        await client.v4PrivatePostMainAccountWithdrawPay({
          ticker: COIN,
          amount: plan.amount,
          address: plan.hotWallet,
          uniqueId: record.clientId,
          network: plan.network.exchangeChain,
        });
      } catch (error) {
        if (error?.httpStatus === 403) {
          return {
            state: 'refused',
            error: 'WITHDRAW_PERMISSION_MISSING',
            exchangeCode: 'HTTP 403',
            exchangeText: 'insufficient permissions',
            permission: PERMISSION,
          };
        }
        if (error?.httpStatus === 412) {
          return {
            state: 'refused',
            error: 'WITHDRAW_REFUSED',
            exchangeCode: 'HTTP 412',
            exchangeText: 'This action is unauthorized. Please, enable Two-Factor authentication.',
          };
        }
        // Only 422 carries the business-rule codes; code 0 (400) is a validation answer whose meaning varies.
        const code = error?.httpStatus === 422 ? errorCode(error) : null;
        return failedSend(LABEL, code, CODES, error);
      }
      return {
        state: 'pending',
        exchangeCode: 'HTTP 201',
        exchangeText: 'WhiteBIT accepted the withdrawal (201); it is followed by its uniqueId',
      };
    },

    /**
     * The history record with this withdrawal's id in `unique_id` or `uniqueId` (decision 5, header comment): the
     * read with the documented `unique_id` filter, then, when it lists no row with the id, one read without an id
     * filter (the newest 100 USDT withdrawals). Rows are counted in the read that found them.
     */
    async resolve(record) {
      const { plan } = record;
      const read = async (filter) =>
        rowsOf(
          (
            await client.v4PrivatePostMainAccountHistory({
              transactionMethod: 2,
              ticker: COIN,
              ...filter,
              limit: 100,
              offset: 0,
            })
          )?.records,
          'the WhiteBIT withdrawal history',
        ).filter((row) => row?.unique_id === record.clientId || row?.uniqueId === record.clientId);
      let own = await read({ unique_id: record.clientId });
      if (own.length === 0) own = await read({});
      if (own.length !== 1) {
        return {
          state: 'unknown',
          notListed: own.length === 0,
          exchangeText:
            own.length === 0
              ? `the WhiteBIT history lists no withdrawal with uniqueId ${record.clientId} yet (read with the unique_id filter, then the newest 100 USDT withdrawals without it)`
              : `the WhiteBIT history lists ${own.length} withdrawals with uniqueId ${record.clientId}`,
        };
      }
      const [row] = own;
      requireType(row, 'status', 'integer', { tracked, what: 'the WhiteBIT withdrawal record' });
      if (typeof row.address === 'string' && !sameAddress(row.address, plan.hotWallet)) {
        return {
          state: 'unknown',
          exchangeText: `the WhiteBIT withdrawal record names the address ${row.address}, not the hot wallet`,
        };
      }
      const outcome = statusOutcome(LABEL, STATUS, integerOf(row.status), {
        ...(typeof row.transaction_id === 'string' ? { exchangeId: row.transaction_id } : {}),
      });
      if (outcome.state === 'success') {
        outcome.txId = typeof row.transactionHash === 'string' ? row.transactionHash : null;
        outcome.txHash = txHashOf(row.transactionHash);
        if (typeof row.fee === 'string') outcome.fee = row.fee;
      }
      return outcome;
    },
  };
}
