// Hyperliquid withdrawals to the hot wallet (spec "Hyperliquid and Aster in fundkit" v2, decisions 5 (b), 15, 16 and
// 19): one step, because withdraw3 pays the hot wallet on Arbitrum One directly. The signer signs the action with the
// Hyperliquid wallet key (destination: the hot wallet only); fundkit journals the withdrawal with its `time` (the
// action's nonce, in ms, as the record's clientId) before the one POST to /exchange, and finds it again in the
// Hyperliquid ledger: the `withdraw` entry whose nonce is time x 1000, whose hash is the Arbitrum transaction.
//
// Sources: src/hyperliquid.mjs (the action, its signature, the observed fee behaviour) and src/venues/hyperliquid-info.mjs
// (the info and exchange endpoints). The answer {"status":"ok"} makes the withdrawal pending; {"status":"err",
// "response":"<text>"} is Hyperliquid's documented refusal (nothing was withdrawn); any other answer, or none, is
// unknown. The ledger lists a withdrawal only after its finalisation on Arbitrum One (about 4 minutes, observed).

import { compareDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import { WITHDRAW_FEE } from '../hyperliquid.mjs';
import { createHyperliquidTransfers } from '../transfers/hyperliquid.mjs';
import { errorBody } from '../transfers/common.mjs';
import { hyperliquidInfo } from '../venues/hyperliquid-info.mjs';
import { NOTHING_WITHDRAWN } from './common.mjs';
import { amountSent } from './plan.mjs';

const LABEL = 'Hyperliquid';
/** How far before the journal time the ledger is read for the withdrawal (clock slack). */
const LEDGER_MARGIN_MS = 10 * 60_000;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Decision 19: {"status":"err","response":"<text>"} is Hyperliquid's documented refusal. */
function refusalOf(answer) {
  if (isObject(answer) && answer.status === 'err' && typeof answer.response === 'string') {
    return { state: 'refused', exchangeCode: 'err', exchangeText: answer.response };
  }
  return null;
}

export function createHyperliquidWithdrawals(client, transfers, { wallet } = {}) {
  const info = hyperliquidInfo(client);
  const balance = transfers ?? createHyperliquidTransfers(client, { wallet });

  return {
    exchange: 'hyperliquid',
    label: LABEL,
    coin: 'USDC',
    feeMode: 'deducted',
    feeModeText:
      'withdraw3: Hyperliquid takes its fixed 1 USDC fee out of the amount of the action (observed 2026-12-13), so ' +
      'fundkit sends the amount plus 1 USDC and the amount arrives',
    whereToCheck: 'the Hyperliquid ledger (Portfolio > Deposits and Withdrawals)',
    detect: () => balance.detect(),
    source: (context) => ({
      account: context.deposit,
      label: context.deposit === 'unified' ? 'unified' : 'perpetuals',
    }),
    /** Decision 16: the available USDC, or BALANCE_UNREADABLE naming the mode (a withdrawal is then refused). */
    available: (context) => balance.depositAvailable(context),
    /** The action's time (ms), journaled as the clientId before the POST; the ledger nonce is it x 1000. */
    clientIdFor: () => String((wallet?.now ?? Date.now)()),

    /** Decision 19: an amount of 1 USDC or less is refused. */
    async checkAmount(amount) {
      if (compareDecimal(amount, WITHDRAW_FEE) <= 0) {
        throw hold(
          'WITHDRAW_BELOW_MINIMUM',
          `fundkit withdraws more than 1 USDC from Hyperliquid (its fee is 1 USDC); ${amount} USDC is not. ${NOTHING_WITHDRAWN}`,
        );
      }
    },

    async config(network) {
      if (network.key !== 'arbitrum') {
        throw hold(
          'NETWORK_NOT_LISTED',
          `Hyperliquid withdraws USDC on Arbitrum One only, not on ${network.label}`,
        );
      }
      return {
        chain: network.ids.hyperliquid,
        enabled: true,
        reason: 'Hyperliquid withdraws USDC to Arbitrum One',
        fee: WITHDRAW_FEE,
        feeField: 'the fixed Hyperliquid withdrawal fee of 1 USDC',
        minimum: '1',
        minimumField: 'fundkit refuses 1 USDC or less (decision 19)',
        precision: 6,
        readAt: new Date((wallet?.now ?? Date.now)()).toISOString(),
      };
    },

    /** The one POST of the signed withdraw3 action (decision 19). */
    async send(record) {
      const { plan } = record;
      const time = Number(record.clientId);
      let signed;
      try {
        const signer = await wallet.signer();
        if (!signer) throw hold('HOT_WALLET_LOCKED', 'the signer is not running');
        signed = await signer.signHyperliquidWithdraw({
          amount: amountSent(plan),
          time,
          destination: plan.hotWallet,
        });
      } catch (error) {
        // Nothing was posted: the signer refused or is not running.
        return {
          state: 'refused',
          error: typeof error?.code === 'string' ? error.code : 'SIGNER_FAILED',
          exchangeCode: 'signer',
          exchangeText: `the signer did not sign the withdrawal (${error?.message ?? 'error'}); nothing was posted`,
        };
      }
      let answer;
      try {
        answer = await info.exchange({
          action: signed.action,
          nonce: signed.nonce,
          signature: signed.signature,
        });
      } catch (error) {
        const refused = refusalOf(errorBody(error));
        if (refused) return refused;
        return {
          state: 'unknown',
          exchangeText: `no documented answer from Hyperliquid (${error?.name ?? 'error'})`,
        };
      }
      if (isObject(answer) && answer.status === 'ok') {
        return {
          state: 'pending',
          exchangeCode: 'ok',
          exchangeText: 'Hyperliquid accepted the withdrawal (status ok)',
        };
      }
      return (
        refusalOf(answer) ?? {
          state: 'unknown',
          exchangeText: `Hyperliquid answered ${JSON.stringify(answer)?.slice(0, 200)}, not a documented answer`,
        }
      );
    },

    /**
     * Decision 19: the ledger's `withdraw` entry whose nonce is the action's time x 1000; its hash is the Arbitrum
     * transaction, read on chain for the arrival (run.mjs). None yet: not listed (it appears after finalisation).
     */
    async resolve(record) {
      const time = Number(record.clientId);
      const nonce = time * 1000;
      const rows = await info.ledger(wallet.address, Date.parse(record.journaledAt) - LEDGER_MARGIN_MS);
      const own = rows.filter(
        (row) => isObject(row?.delta) && row.delta.type === 'withdraw' && row.delta.nonce === nonce,
      );
      if (own.length === 0) {
        return {
          state: 'unknown',
          notListed: true,
          exchangeText: `the Hyperliquid ledger lists no withdraw with nonce ${nonce} yet (it appears once the withdrawal is finalised on Arbitrum One)`,
        };
      }
      if (own.length > 1) {
        return {
          state: 'unknown',
          exchangeText: `the Hyperliquid ledger lists ${own.length} withdraws with nonce ${nonce}`,
        };
      }
      const [row] = own;
      const txHash =
        typeof row.hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(row.hash) ? row.hash.toLowerCase() : null;
      return {
        state: 'success',
        exchangeId: String(nonce),
        exchangeStatus: 'withdraw',
        exchangeText: `the Hyperliquid ledger lists the withdraw (usdc ${JSON.stringify(row.delta.usdc ?? null)})`,
        txId: typeof row.hash === 'string' ? row.hash : null,
        txHash,
        ...(typeof row.delta.fee === 'string' ? { fee: row.delta.fee } : {}),
      };
    },
  };
}
