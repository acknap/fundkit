// Aster withdrawals to the hot wallet in two steps (spec "Hyperliquid and Aster in fundkit" v2, decisions 5 (c), 11,
// 14 and 23): step 1 is the Aster withdrawal to the Aster wallet (POST /fapi/v3/aster/user-withdraw, receiver the Aster
// wallet, its userSignature built by the signer with the Aster wallet key); step 2, sent by withdraw_status once step 1's
// arrival in the Aster wallet is proved on chain, is an ERC-20 transfer of the arrived amount from the Aster wallet to
// the hot wallet (src/wallet-transfer.mjs). The withdrawal is `arrived` only when step 2's receipt shows the USDT
// Transfer to the hot wallet (src/withdrawals/run.mjs).
//
// Sources (src/aster.mjs): user-withdraw-info gives balances.USDT.chainBalances.<chainId> {withdrawFee,
// perpMaxWithdrawAmount, chainLimit} and userRemainingDailyLimit (USD); the withdrawal answers {withdrawId, hash}
// ("hash is not the transaction hash"); the deposit-withdraw history lists {id, type WITHDRAW, asset, amount, state
// PROCESSING | SUCCESS | FAILED, txHash, time, chainId}. The withdrawal draws on the perpetual account ("if the futures
// account balance is insufficient, funds will be transferred from the spot account"); fundkit plans against the
// perpetual account's maxWithdrawAmount. Aster documents the fee as a field of its own, not whether it is added to or
// taken from the amount (fee mode `unverified`); step 2 moves whatever arrived.

import { compareDecimal, formatUnits } from '../amount.mjs';
import { ASTER_VAULTS } from '../aster.mjs';
import { gasLimitFor, maxNetworkFee, NATIVE_DECIMALS } from '../chain.mjs';
import { hold } from '../errors.mjs';
import { asterFailure, createAsterTransfers } from '../transfers/aster.mjs';
import { CLOCK_SLACK_MS } from '../transfers/common.mjs';
import { asterApi } from '../venues/aster-api.mjs';
import { COIN, DECIMAL, rowsOf, typeProblem } from '../venues/common.mjs';
import { tracksWireTypes } from '../venues/wire.mjs';
import {
  configUnreadable,
  NOTHING_WITHDRAWN,
  REFUSALS,
  sameAddress,
  statusOutcome,
  txHashOf,
} from './common.mjs';
import { addDecimal } from './plan.mjs';

const LABEL = 'Aster';
/** Decision 23: the history states of a WITHDRAW entry. */
const STATUS = Object.freeze({
  PROCESSING: ['pending', 'Aster is processing the withdrawal'],
  SUCCESS: ['success', 'Aster completed the withdrawal'],
  FAILED: ['failed', 'Aster reports the withdrawal as failed'],
});
/** Gas a transfer that writes a balance from zero needs beyond one that sends nothing (the step 2 estimate). */
const STORAGE_MARGIN = 25_000n;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Decision 11, for a withdrawal: the most step 2's network fee can be (a transfer from the Aster wallet to the hot
 * wallet, estimated without an amount, the Aster wallet holding none yet, plus a margin for the balance it writes) and
 * the Aster wallet's native coin against it.
 */
export async function withdrawalStepGas(chain, network, { wallet, hotWallet, token }) {
  const fees = await chain.fees();
  let estimate;
  try {
    estimate = await chain.estimateTransferGas({ from: wallet, to: hotWallet, amountUnits: 0n, token });
  } catch (error) {
    throw hold(
      'GAS_ESTIMATE_FAILED',
      `the network fee estimate of step 2 failed (${error?.shortMessage ?? error?.message ?? 'error'}). ${NOTHING_WITHDRAWN}`,
    );
  }
  const maxFee = maxNetworkFee(gasLimitFor(estimate + STORAGE_MARGIN), fees);
  const native = await chain.nativeBalance(wallet);
  if (native < maxFee) {
    throw hold(
      'INSUFFICIENT_GAS',
      `the Aster wallet ${wallet} holds ${formatUnits(native, NATIVE_DECIMALS)} ${network.nativeSymbol} on ${network.label}, ` +
        `less than the network fee of up to ${formatUnits(maxFee, NATIVE_DECIMALS)} ${network.nativeSymbol} that step 2 ` +
        `(the Aster wallet to the hot wallet) needs. ${NOTHING_WITHDRAWN} Send ${network.nativeSymbol} to the Aster wallet first.`,
    );
  }
  return {
    symbol: network.nativeSymbol,
    balance: formatUnits(native, NATIVE_DECIMALS),
    estimatedFee: formatUnits(maxFee, NATIVE_DECIMALS),
    enough: true,
  };
}

export function createAsterWithdrawals(client, transfers, { wallet } = {}) {
  const tracked = tracksWireTypes(client);
  const api = asterApi(client, wallet);
  const balance = transfers ?? createAsterTransfers(client, { wallet });
  const now = () => (wallet?.now ?? Date.now)();

  /** The withdrawal's own history row: by withdrawId, else the one unclaimed match after the journal time. */
  async function historyRow(record, { claimed = new Set() } = {}) {
    const { plan } = record;
    const rows = rowsOf(
      await api.request('POST', '/fapi/v3/aster/deposit-withdraw-history'),
      'the Aster deposit-withdraw history',
    ).filter((row) => isObject(row) && row.type === 'WITHDRAW');
    const id = record.outcome?.exchangeId;
    if (id) {
      const own = rows.filter((row) => String(row.id) === id);
      if (own.length === 1) return { row: own[0] };
      return {
        row: null,
        reason:
          own.length === 0
            ? `the Aster history lists no withdrawal ${id} yet`
            : `the Aster history lists ${own.length} withdrawals ${id}`,
      };
    }
    const since = Date.parse(record.journaledAt) - CLOCK_SLACK_MS;
    const candidates = rows.filter(
      (row) =>
        row.asset === COIN &&
        Number(row.chainId) === plan.network.chainId &&
        typeof row.amount === 'string' &&
        DECIMAL.test(row.amount) &&
        compareDecimal(row.amount, plan.amount) === 0 &&
        Number.isSafeInteger(row.time) &&
        row.time >= since &&
        !claimed.has(String(row.id)),
    );
    if (candidates.length === 1) return { row: candidates[0], matched: true };
    return {
      row: null,
      reason:
        candidates.length === 0
          ? 'the Aster history lists no matching withdrawal yet'
          : `the Aster history lists ${candidates.length} matching withdrawals, so fundkit cannot tell which one it is`,
    };
  }

  return {
    exchange: 'aster',
    label: LABEL,
    coin: COIN,
    feeMode: 'unverified',
    feeModeText:
      'Aster documents the withdrawal fee as a field of its own, not whether it is added to or taken from the amount; ' +
      'fundkit sends the amount unchanged, the fee is at most the one shown, and step 2 moves whatever arrived',
    whereToCheck: 'the Aster withdrawal history (Assets > History > Withdrawals) and the Aster wallet',
    detect: () => balance.detect(),
    source: () => ({ account: 'perp', label: 'perpetual' }),
    /** The perpetual account's maxWithdrawAmount (decision 20). */
    available: (context) => balance.tradingTransferable(context),
    clientIdFor: () => null,
    /** The signer that holds the Aster wallet key (step 2 of the withdrawal). */
    walletSigner: () => wallet.signer(),

    /** Decision 23: the fee and the limits of the network, from user-withdraw-info, before the card. */
    async config(network) {
      const chainId = network.chainId;
      if (!ASTER_VAULTS[chainId]) {
        throw hold(
          'NETWORK_NOT_LISTED',
          `fundkit withdraws from Aster on BNB Smart Chain and Arbitrum One only`,
        );
      }
      const info = await api.request('POST', '/fapi/v3/aster/user-withdraw-info');
      if (!isObject(info) || !isObject(info.balances)) {
        throw hold('BAD_RESPONSE', 'Aster answered user-withdraw-info without balances');
      }
      const usdt = info.balances[COIN];
      const row =
        isObject(usdt) && isObject(usdt.chainBalances) ? usdt.chainBalances[String(chainId)] : undefined;
      if (!isObject(row)) {
        throw hold(
          'NETWORK_NOT_LISTED',
          `Aster's user-withdraw-info lists no USDT withdrawal on chain ${chainId} for this account`,
        );
      }
      const decimal = (holder, key, field) => {
        const problem = typeProblem(holder, key, 'string', { tracked });
        if (problem || !DECIMAL.test(holder[key])) {
          throw configUnreadable(LABEL, network, field, problem ?? JSON.stringify(holder[key]));
        }
        return holder[key];
      };
      const fee = decimal(row, 'withdrawFee', `chainBalances.${chainId}.withdrawFee`);
      return {
        chain: String(chainId),
        enabled: true,
        reason: `Aster lists USDT withdrawals on ${network.label}`,
        fee,
        feeField: `user-withdraw-info balances.USDT.chainBalances.${chainId}.withdrawFee`,
        minimum: '0',
        minimumField: 'Aster publishes no withdrawal minimum in user-withdraw-info',
        precision: null,
        limits: {
          perpMaxWithdrawAmount: decimal(
            row,
            'perpMaxWithdrawAmount',
            `chainBalances.${chainId}.perpMaxWithdrawAmount`,
          ),
          chainLimit: decimal(row, 'chainLimit', `chainBalances.${chainId}.chainLimit`),
          ...(typeof info.userRemainingDailyLimit === 'string' && DECIMAL.test(info.userRemainingDailyLimit)
            ? { userRemainingDailyLimit: info.userRemainingDailyLimit }
            : {}),
        },
        readAt: new Date(now()).toISOString(),
      };
    },

    /** Decision 23: the limits read with the fee hold an amount (plus fee) above them. */
    checkLimits({ amount, config, network }) {
      const debit = addDecimal(amount, config.fee);
      const { perpMaxWithdrawAmount, chainLimit, userRemainingDailyLimit } = config.limits;
      for (const [figure, field] of [
        [perpMaxWithdrawAmount, 'perpMaxWithdrawAmount'],
        [chainLimit, 'chainLimit'],
        [userRemainingDailyLimit, 'userRemainingDailyLimit (USD)'],
      ]) {
        if (figure !== undefined && compareDecimal(debit, figure) > 0) {
          throw hold(
            'WITHDRAW_LIMIT',
            `${amount} USDT and Aster's fee of ${config.fee} USDT (${debit}) are above Aster's ${field} of ${figure} on ${network.label}. ${NOTHING_WITHDRAWN}`,
          );
        }
      }
    },

    /** Decision 11: step 2's fee against the Aster wallet's native coin, before the plan. */
    async planRoute({ network, hotWallet, chain }) {
      const token = { symbol: COIN, contract: network.usdt, decimals: network.decimals };
      const walletGas = await withdrawalStepGas(chain, network, { wallet: wallet.address, hotWallet, token });
      return { kind: 'aster', wallet: wallet.address, walletGas };
    },

    /** Decision 11, again just before step 1 is sent. */
    async recheckRoute(plan, { chain }) {
      await withdrawalStepGas(chain, chain.network, {
        wallet: plan.route.wallet,
        hotWallet: plan.hotWallet,
        token: plan.token,
      });
    },

    /** Decision 23: the one withdrawal POST, receiver the Aster wallet. */
    async send(record) {
      const { plan } = record;
      let sent;
      try {
        sent = await api.withdraw({ chainId: plan.network.chainId, amount: plan.amount, fee: plan.fee });
      } catch (error) {
        const failure = asterFailure(error, {
          permission: 'withdrawal permission of the request signer, and its IP whitelist',
        });
        if (failure.state === 'refused') {
          return {
            ...failure,
            error:
              failure.error === 'TRANSFER_PERMISSION_MISSING'
                ? REFUSALS.permission
                : (failure.error ?? REFUSALS.other),
          };
        }
        return failure;
      }
      const { answer, signed } = sent;
      if (!sameAddress(signed.receiver, plan.route.wallet)) {
        return {
          state: 'unknown',
          exchangeText: 'the signed withdrawal names another receiver than the plan',
        };
      }
      const id = isObject(answer) ? answer.withdrawId : undefined;
      if (typeof id === 'string' || Number.isSafeInteger(id)) {
        return {
          state: 'pending',
          exchangeId: String(id),
          exchangeText: `Aster accepted the withdrawal (withdrawId ${id}; its hash ${typeof answer.hash === 'string' ? answer.hash : 'none'} is a signature digest, not a transaction hash)`,
        };
      }
      return {
        state: 'unknown',
        exchangeText: `Aster answered ${JSON.stringify(answer)?.slice(0, 200)} without a withdrawId`,
      };
    },

    /** Decision 23: by withdrawId, or by a history match when the POST answer was lost. */
    async resolve(record, { claimed = new Set() } = {}) {
      const found = await historyRow(record, { claimed });
      if (!found.row) return { state: 'unknown', notListed: true, exchangeText: found.reason };
      const { row } = found;
      if (typeof row.state !== 'string') {
        return { state: 'unknown', exchangeText: 'the Aster history row has no state' };
      }
      const outcome = statusOutcome(LABEL, STATUS, row.state, {
        exchangeId: String(row.id),
        historyId: String(row.id),
      });
      if (outcome.state === 'success') {
        outcome.txId = typeof row.txHash === 'string' ? row.txHash : null;
        outcome.txHash = txHashOf(row.txHash);
      }
      return outcome;
    },
  };
}
