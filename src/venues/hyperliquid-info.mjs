// Hyperliquid reads by wallet address, without a key (spec "Hyperliquid and Aster in fundkit" v2, decisions 16, 18 (g)
// and 19), and the one exchange POST of a withdrawal. fundkit uses the pinned ccxt client as its HTTP client only
// (`client.fetch`): ccxt builds and signs nothing here.
//
// Sources (read 2026-12-13): Hyperliquid docs, "Info endpoint" (POST https://api.hyperliquid.xyz/info with a JSON body
// {type, user, ...}): "userAbstraction" answers a JSON string (observed: "unifiedAccount", "portfolioMargin",
// "disabled", "default", "dexAbstraction"); "clearinghouseState" answers {withdrawable (decimal string), ...};
// "spotClearinghouseState" answers {balances: [{coin, token, total, hold, ...}]} (decimal strings; observed to list
// only tokens the user holds); "userNonFundingLedgerUpdates" {user, startTime, endTime?} answers [{time (ms), hash,
// delta {type, ...}}]. "Exchange endpoint": POST https://api.hyperliquid.xyz/exchange {action, nonce, signature}
// answers {"status":"ok","response":{"type":"default"}} or {"status":"err","response":"<text>"}. Recorded answers of
// each mode: tests/fixtures/hyperliquid/info.json.

import { compareDecimal, subtractDecimal } from '../amount.mjs';
import { hold } from '../errors.mjs';
import { HYPERLIQUID_API } from '../hyperliquid.mjs';
import { DECIMAL, rowsOf, typeProblem } from './common.mjs';
import { tracksWireTypes } from './wire.mjs';

const JSON_HEADERS = Object.freeze({ 'Content-Type': 'application/json' });

/** Decision 16: the account modes fundkit reads a balance of, with their words. */
export const READABLE_MODES = Object.freeze({
  unifiedAccount: 'unified account',
  disabled: 'standard (abstraction disabled)',
  default: 'standard (default)',
});

/** The answer of `client.fetch` as JSON: ccxt returns a top-level JSON string as its raw text. */
function asJson(answer) {
  if (typeof answer !== 'string') return answer;
  try {
    return JSON.parse(answer);
  } catch {
    throw hold('BAD_RESPONSE', 'Hyperliquid answered with text that is not JSON');
  }
}

/** A decimal string sent as a JSON string (never a converted number), or a BAD_RESPONSE hold naming `what`. */
function decimalOf(row, key, what, tracked) {
  const problem = typeProblem(row, key, 'string', { tracked });
  if (problem || !DECIMAL.test(row[key])) {
    throw hold(
      'BALANCE_UNREADABLE',
      `Hyperliquid ${what} is ${problem ?? JSON.stringify(row[key])}, not a decimal string`,
    );
  }
  return row[key];
}

export function hyperliquidInfo(client) {
  const tracked = tracksWireTypes(client);

  async function info(body) {
    return asJson(
      await client.fetch(`${HYPERLIQUID_API}/info`, 'POST', { ...JSON_HEADERS }, JSON.stringify(body)),
    );
  }

  return {
    tracked,

    /** The account mode string (userAbstraction). */
    async mode(user) {
      const answer = await info({ type: 'userAbstraction', user });
      if (typeof answer !== 'string') {
        throw hold(
          'ACCOUNT_MODE_UNKNOWN',
          'Hyperliquid answered userAbstraction with something other than a string',
        );
      }
      return answer;
    },

    /**
     * Decision 16: {mode, modeText, readable, amount, field} for the wallet. For unifiedAccount the available USDC is
     * the USDC total minus its hold in the spot clearinghouse state; for disabled and default the clearinghouse
     * state's withdrawable. Any other mode is not readable (`readable` false, no amount).
     */
    async balance(user) {
      const mode = await this.mode(user);
      if (!Object.hasOwn(READABLE_MODES, mode)) {
        return { mode, modeText: mode, readable: false, amount: null, field: null };
      }
      if (mode === 'unifiedAccount') {
        const state = await info({ type: 'spotClearinghouseState', user });
        const rows = rowsOf(state?.balances, 'the Hyperliquid spot clearinghouse balances');
        const usdc = rows.filter((row) => row?.coin === 'USDC');
        if (usdc.length > 1) {
          throw hold('BALANCE_UNREADABLE', 'Hyperliquid lists more than one USDC spot balance');
        }
        if (usdc.length === 0) {
          return {
            mode,
            modeText: READABLE_MODES[mode],
            readable: true,
            amount: '0',
            field: 'spot USDC total - hold (no USDC row)',
          };
        }
        const total = decimalOf(usdc[0], 'total', 'spot USDC total', tracked);
        const held = decimalOf(usdc[0], 'hold', 'spot USDC hold', tracked);
        const amount = compareDecimal(total, held) > 0 ? subtractDecimal(total, held) : '0';
        return {
          mode,
          modeText: READABLE_MODES[mode],
          readable: true,
          amount,
          field: 'spot USDC total - hold',
        };
      }
      const state = await info({ type: 'clearinghouseState', user });
      if (!state || typeof state !== 'object' || Array.isArray(state)) {
        throw hold(
          'BAD_RESPONSE',
          'Hyperliquid answered clearinghouseState with something other than an object',
        );
      }
      const amount = decimalOf(state, 'withdrawable', 'clearinghouseState withdrawable', tracked);
      return {
        mode,
        modeText: READABLE_MODES[mode],
        readable: true,
        amount,
        field: 'clearinghouseState withdrawable',
      };
    },

    /** userNonFundingLedgerUpdates of `user` from `startTime` (ms) to `endTime` (ms, optional): its rows. */
    async ledger(user, startTime, endTime) {
      const answer = await info({
        type: 'userNonFundingLedgerUpdates',
        user,
        startTime: Math.max(0, Math.floor(startTime)),
        ...(endTime === undefined ? {} : { endTime: Math.floor(endTime) }),
      });
      return rowsOf(answer, 'the Hyperliquid ledger updates');
    },

    /** The one POST of a signed action to the exchange endpoint; resolves to the parsed answer. */
    async exchange(payload) {
      return asJson(
        await client.fetch(
          `${HYPERLIQUID_API}/exchange`,
          'POST',
          { ...JSON_HEADERS },
          JSON.stringify(payload),
        ),
      );
    },
  };
}
