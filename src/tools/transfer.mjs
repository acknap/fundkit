// exchange_balances, exchange_transfer and exchange_transfer_status (Phase B), and the automatic
// transfer after a credited top-up (decision 7).

import { z } from 'zod';
import { EXCHANGE_CHOICES, exchangeLabel, normalizeExchange } from '../credentials/exchanges.mjs';
import { coinOf } from '../networks.mjs';
import { hold, isHold } from '../errors.mjs';
import { redact } from '../log.mjs';
import { jsonResult } from '../result.mjs';
import { executeTransfer, holdAnswer, transferAnswer, transferStatus } from '../transfers/run.mjs';
import { inspectTransfer, isTransferId, planTransferId } from '../transfers/record.mjs';

/** Where the owner's procedure for a damaged transfer record is documented. */
const DAMAGED_TRANSFER = 'docs/troubleshooting.md, section "A damaged transfer record"';

/**
 * The warning every transfer result carries while transfers/ holds a damaged record (never a plan
 * record: plans/ has its own warning), or null.
 */
export async function transferWarning(journal) {
  let entries;
  try {
    entries = journal.listTransfers();
  } catch (error) {
    return {
      damagedRecords: [],
      unblock: DAMAGED_TRANSFER,
      message: `the transfer journal ${journal.transfersDir} could not be listed (${error.code ?? error.message}), so damaged transfer records cannot be ruled out.`,
    };
  }
  const damagedRecords = [];
  for (const entry of entries) {
    const info = inspectTransfer(entry);
    if (info.trusted) continue;
    damagedRecords.push({ file: info.file, damage: info.damage, unverified: info.unverified });
  }
  if (damagedRecords.length === 0) return null;
  return {
    damagedRecords,
    unblock: DAMAGED_TRANSFER,
    message:
      `the transfer journal in ${journal.transfersDir} holds ${damagedRecords.length === 1 ? 'a damaged record' : `${damagedRecords.length} damaged records`}: ` +
      `${damagedRecords.map((record) => record.file).join(', ')}. fundkit never sends such a transfer; it may have moved ` +
      `funds, so check the exchange's transfer history. Other transfers are not affected: ${DAMAGED_TRANSFER}.`,
  };
}

/**
 * The three transfer tools. Options: credentials (the CredentialSession), journal, adapterFor(exchange,
 * keys) -> transfer adapter, log, now.
 */
export function createTransferTools({ credentials, journal, adapterFor, log, now = Date.now }) {
  const scrub = (text) => redact(String(text), credentials.values());

  /** The exchange's transfer adapter, or the credentials-needed answer (as the top-up tools give it). */
  async function adapterOf(exchange, resume) {
    const keys = await credentials.keysFor(exchange);
    if (!keys) {
      const refused = credentials.refusal?.(exchange) ? { code: 'DOPPLER_VALUE_REFUSED' } : {};
      return {
        needed: credentials.credentialsNeeded([exchange], {
          resume,
          why: credentials.lastProblem ?? undefined,
          ...refused,
        }),
      };
    }
    return { adapter: await adapterFor(exchange, keys) };
  }

  function unknownExchange() {
    return {
      error: 'UNKNOWN_EXCHANGE',
      hold: true,
      message: `exchange must be one of: ${EXCHANGE_CHOICES}`,
      nothingMoved: true,
    };
  }

  /** An exchange read that failed: a hold (nothing moved), the secret values redacted. */
  function readFailure(label, error) {
    if (isHold(error)) return holdAnswer(error, scrub);
    const message = scrub(error?.message ?? String(error));
    log(`transfer read failed: ${message}`);
    return {
      error: 'EXCHANGE_ERROR',
      hold: true,
      message: `${label} could not be read: ${message}. Nothing was moved.`,
      nothingMoved: true,
    };
  }

  async function balances(args) {
    const exchange = normalizeExchange(args.exchange);
    if (!exchange) return unknownExchange();
    const { adapter, needed } = await adapterOf(exchange, {
      tool: 'exchange_balances',
      arguments: { ...args },
    });
    if (needed) return needed;
    const label = exchangeLabel(exchange);
    // Spec "Hyperliquid and Aster in fundkit" v2, decision 8: the amount fields name the exchange's coin
    // (availableUSDC and transferableUSDC for Hyperliquid; availableUSDT and transferableUSDT for the others).
    const coin = coinOf(exchange);
    let context;
    try {
      context = await adapter.detect();
    } catch (error) {
      return readFailure(label, error);
    }
    // Spec v3, decision 1: each figure on its own; one that cannot be read is named with its code, and the
    // mode, the accounts and every other figure are still returned.
    const unreadable = [];
    async function figure(side, read) {
      try {
        const { amount, field } = await read();
        return { amount, field, problem: {} };
      } catch (error) {
        const failed = readFailure(label, error);
        unreadable.push(`${side}: ${failed.message}`);
        return { amount: null, field: null, problem: { error: failed.error, message: failed.message } };
      }
    }
    const deposit = await figure('deposit', () => adapter.depositAvailable(context, context.deposit));
    const trading = context.needed
      ? await figure('trading', () => adapter.tradingTransferable(context))
      : { amount: null, field: null, problem: {} };
    // KuCoin Classic: the Spot account (TRADE) as well, where some deposit addresses credit.
    const spotAccount = adapter.spotAccount?.(context) ?? null;
    const spot = spotAccount
      ? await figure('spot', () => adapter.depositAvailable(context, spotAccount))
      : null;
    return {
      exchange,
      mode: context.mode,
      modeText: context.modeText,
      deposit: {
        account: context.deposit,
        [`available${coin}`]: deposit.amount,
        field: deposit.field,
        ...deposit.problem,
      },
      trading: {
        account: context.trading,
        [`transferable${coin}`]: trading.amount,
        field: trading.field,
        ...trading.problem,
      },
      ...(spot
        ? {
            spot: {
              account: spotAccount,
              label: 'spot account',
              [`available${coin}`]: spot.amount,
              field: spot.field,
              ...spot.problem,
            },
          }
        : {}),
      transferNeeded: context.needed,
      ...(context.needed
        ? {}
        : {
            message: `${label} in ${context.modeText} mode trades from the account deposits go to; no transfer is needed.`,
          }),
      ...(unreadable.length > 0
        ? { unreadable: `fundkit could not read every figure (${unreadable.join(' ')})` }
        : {}),
    };
  }

  async function transfer(args) {
    const exchange = normalizeExchange(args.exchange);
    if (!exchange) return unknownExchange();
    // `from: "spot"`: KuCoin Classic's Spot account (TRADE) to the Futures account only; anything else is held
    // before any read (a KuCoin unified account is held by the adapter once the mode is read).
    if (
      args.from !== undefined &&
      (args.from !== 'spot' || exchange !== 'kucoin' || args.direction !== 'to_trading')
    ) {
      return {
        error: 'TRANSFER_SOURCE_UNSUPPORTED',
        hold: true,
        message:
          `from ${JSON.stringify(args.from)} is not supported here: from "spot" moves USDT from the KuCoin Spot ` +
          'account (TRADE) to the Futures account of a KuCoin Classic account only (exchange "kucoin", ' +
          'direction "to_trading"). Nothing was moved.',
        nothingMoved: true,
      };
    }
    const { adapter, needed } = await adapterOf(exchange, {
      tool: 'exchange_transfer',
      arguments: { ...args },
    });
    if (needed) return needed;
    const answer = await executeTransfer({
      adapter,
      journal,
      exchange,
      direction: args.direction,
      amount: args.amount,
      ...(args.from === 'spot' ? { depositAccount: 'TRADE' } : {}),
      scrub,
      now,
    });
    if (answer.transferId) {
      log(`transfer ${answer.transferId}: ${answer.status} (${exchange} ${args.direction})`);
    }
    return answer;
  }

  async function status({ transferId }) {
    if (!isTransferId(transferId)) {
      return { error: 'TRANSFER_UNKNOWN', message: 'that is not a fundkit transfer id (tr-<32 hex digits>)' };
    }
    return transferStatus({
      journal,
      transferId,
      adapterFor: (exchange) =>
        adapterOf(exchange, { tool: 'exchange_transfer_status', arguments: { transferId } }),
      scrub,
      now,
    });
  }

  /** `tool` with the transfer journal warning added to every result (never the plans warning). */
  const warned =
    (tool) =>
    async (...args) => {
      let answer;
      try {
        answer = await tool(...args);
      } catch (error) {
        answer = readFailure('the exchange', error);
      }
      const warning = await transferWarning(journal);
      return warning ? { ...answer, journalWarning: warning } : answer;
    };

  /**
   * Decision 7, at topup_prepare: the trading account the credited USDT will move to, and whether the
   * exchange says the deposit goes to the trading account already (OKX address `to` 18; KuCoin `to` /
   * `toAccountType` equal to the trading account). The mode is read now and fails closed (no plan).
   */
  async function planThen(exchange, deposit) {
    const { adapter, needed } = await adapterOf(exchange, null);
    if (needed) throw hold('CREDENTIALS_NEEDED', needed.message);
    let context;
    try {
      context = await adapter.detect();
    } catch (error) {
      // The hold may quote the exchange's answer: redacted before it reaches the top-up result.
      if (isHold(error)) throw hold(error.code, scrub(error.message));
      throw error;
    }
    const creditsTo = typeof deposit?.creditsTo === 'string' ? deposit.creditsTo : null;
    return {
      account: context.trading,
      mode: context.mode,
      depositAccount: creditsTo,
      depositCreditsTrading:
        creditsTo !== null && creditsTo.toUpperCase() === String(context.trading).toUpperCase(),
    };
  }

  /** A hold at the automatic transfer, journaled as its outcome so that it is never attempted again. */
  function journalHeld(plan, transferId, amount, answer) {
    const record = {
      version: 1,
      kind: 'transfer',
      transferId,
      exchange: plan.exchange,
      mode: plan.thenToTrading.mode,
      direction: 'to_trading',
      from: '(not sent)',
      to: plan.thenToTrading.account,
      amount,
      clientId: null,
      createdAt: new Date(now()).toISOString(),
      origin: { planId: plan.planId },
      state: 'refused',
      outcome: { state: 'refused', held: true, error: answer.error, exchangeText: answer.message },
    };
    journal.saveTransfer(record);
    return transferAnswer(record, null);
  }

  /**
   * Decision 7, at topup_status: on the final credit of a plan with thenToTrading, its one automatic
   * transfer (id derived from the plan id), created under the plan lock; later calls report its state.
   * None when the mode needs none or the deposit went to the trading account, and none without a credited
   * amount (with a note). A hold is journaled as the transfer's outcome: never attempted again.
   */
  async function afterCredit(plan, deposit) {
    const label = plan.exchangeLabel;
    const transferId = planTransferId(plan.planId);
    const release = journal.lock(plan.planId);
    if (!release) {
      return { status: 'busy', message: `another call holds plan ${plan.planId}; call topup_status again.` };
    }
    try {
      if (journal.readTransfer(transferId)) return { ...(await status({ transferId })), automatic: true };
      if (plan.thenToTrading.depositCreditsTrading) {
        return {
          status: 'notNeeded',
          nothingMoved: true,
          message: `${label} credits this deposit address to the trading account (${plan.thenToTrading.depositAccount}); no transfer is needed.`,
        };
      }
      if (deposit.locked) {
        // Binance status 6 (topup-auto-transfer spec, decision 4): nothing is sent or journaled until the
        // deposit is unlocked; a later topup_status that sees it unlocked sends the transfer.
        return {
          status: 'waitingUnlock',
          nothingMoved: true,
          message:
            `the automatic transfer to the ${label} trading account (${plan.thenToTrading.account}) waits until ` +
            `${label} unlocks the deposit; nothing is sent or journaled until then. Call topup_status again later.`,
        };
      }
      if (typeof deposit.amount !== 'string') {
        return {
          status: 'noAmount',
          nothingMoved: true,
          note: `no automatic transfer: ${label} gives no credited amount (${deposit.amountUnavailable ?? 'missing'}). Move it with exchange_transfer if wanted.`,
        };
      }
      const { adapter, needed } = await adapterOf(plan.exchange, {
        tool: 'topup_status',
        arguments: { planId: plan.planId },
      });
      if (needed) return needed;
      let depositAccount;
      if (plan.exchange === 'kucoin' && plan.thenToTrading.mode === 'classic') {
        // The account KuCoin's address `to` named at prepare (case-insensitive): MAIN or TRADE (CONTRACT
        // needs no transfer, above); any other or a missing value is not guessed.
        const named = plan.thenToTrading.depositAccount;
        depositAccount = typeof named === 'string' ? named.toUpperCase() : null;
        if (depositAccount !== 'MAIN' && depositAccount !== 'TRADE') {
          return journalHeld(plan, transferId, deposit.amount, {
            error: 'TRANSFER_SOURCE_UNKNOWN',
            message: `the KuCoin deposit address names the account ${JSON.stringify(named ?? null)} (to), not MAIN, TRADE or CONTRACT, so fundkit does not guess where the deposit landed. Nothing was moved.`,
          });
        }
      }
      if (plan.exchange === 'binance') {
        depositAccount = deposit.creditedTo;
        if (depositAccount !== 'MAIN' && depositAccount !== 'FUNDING') {
          return journalHeld(plan, transferId, deposit.amount, {
            error: 'TRANSFER_SOURCE_UNKNOWN',
            message: `the Binance deposit record does not say which wallet it credited (walletType), so fundkit does not guess. Nothing was moved.`,
          });
        }
      }
      const answer = await executeTransfer({
        adapter,
        journal,
        exchange: plan.exchange,
        direction: 'to_trading',
        amount: deposit.amount,
        transferId,
        origin: { planId: plan.planId },
        depositAccount,
        scrub,
        now,
      });
      if (answer.status === 'notNeeded' || answer.error === 'TRANSFER_BUSY') return answer;
      // Never over the plan's journaled transfer: report it.
      if (answer.error === 'TRANSFER_EXISTS') return { ...(await status({ transferId })), automatic: true };
      if (answer.hold) return journalHeld(plan, transferId, deposit.amount, answer);
      log(`automatic transfer ${transferId} for plan ${plan.planId}: ${answer.status}`);
      return { ...answer, automatic: true };
    } finally {
      release();
    }
  }

  return {
    balances: warned(balances),
    transfer: warned(transfer),
    status: warned(status),
    planThen,
    afterCredit,
    adapterOf,
    scrub,
  };
}

/** Registration of exchange_balances, exchange_transfer and exchange_transfer_status. */
export function registerTransferTools(server, tools) {
  server.registerTool(
    'exchange_balances',
    {
      description:
        "Read one of the owner's exchange accounts: the detected account mode, the deposit and trading account " +
        'names, the USDT available in the deposit account, the USDT transferable out of the trading account, and ' +
        'whether a transfer between them is needed in this mode; for KuCoin Classic also the USDT available in ' +
        'the spot account (TRADE). Hyperliquid reports USDC (availableUSDC, transferableUSDC) and needs no transfer; ' +
        'Aster reports its spot (deposit) and perpetual (trading) accounts. Moves nothing.',
      inputSchema: { exchange: z.string().describe(EXCHANGE_CHOICES) },
    },
    async (args) => jsonResult(await tools.balances(args)),
  );
  server.registerTool(
    'exchange_transfer',
    {
      description:
        "Move USDT at once between the exchange's deposit account and its trading account (no confirmation " +
        'card). to_trading never asks for more than the deposit account holds; to_deposit never for more than ' +
        'the exchange reports as transferable; "max" means that figure. Returns done, pending, refused (nothing ' +
        'moved) or unknown (check with exchange_transfer_status). A transfer is sent at most once.',
      inputSchema: {
        exchange: z.string().describe(EXCHANGE_CHOICES),
        direction: z.enum(['to_trading', 'to_deposit']),
        amount: z.string().describe('Exact decimal USDT amount, e.g. "2" or "10.5", or "max"'),
        from: z
          .enum(['spot'])
          .optional()
          .describe(
            'Optional, KuCoin Classic with to_trading only: "spot" moves from the spot account (TRADE) instead of ' +
              'the deposit account (MAIN); anywhere else it is held (TRANSFER_SOURCE_UNSUPPORTED).',
          ),
      },
    },
    async (args) => jsonResult(await tools.transfer(args)),
  );
  server.registerTool(
    'exchange_transfer_status',
    {
      description:
        'The state of one journaled transfer (tr-...): done, pending, refused or unknown, read from the ' +
        'exchange by its client id or its transfer history. Never sends anything.',
      inputSchema: { transferId: z.string() },
    },
    async (args) => jsonResult(await tools.status(args)),
  );
}
