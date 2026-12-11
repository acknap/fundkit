// exchange_balances, exchange_transfer and exchange_transfer_status (Phase B), and the automatic
// transfer after a credited top-up (decision 7).

import { z } from 'zod';
import { EXCHANGE_CHOICES, exchangeLabel, normalizeExchange } from '../credentials/exchanges.mjs';
import { isHold } from '../errors.mjs';
import { redact } from '../log.mjs';
import { jsonResult } from '../result.mjs';
import { executeTransfer, holdAnswer, transferStatus } from '../transfers/run.mjs';
import { inspectTransfer, isTransferId } from '../transfers/record.mjs';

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
    if (isHold(error)) return holdAnswer(error);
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
    try {
      const context = await adapter.detect();
      const deposit = await adapter.depositAvailable(context, context.deposit);
      if (!context.needed) {
        return {
          exchange,
          mode: context.mode,
          modeText: context.modeText,
          deposit: { account: context.deposit, availableUSDT: deposit.amount, field: deposit.field },
          trading: { account: context.trading, transferableUSDT: null, field: null },
          transferNeeded: false,
          message: `${label} in ${context.modeText} mode trades from the account deposits go to; no transfer is needed.`,
        };
      }
      const trading = await adapter.tradingTransferable(context);
      return {
        exchange,
        mode: context.mode,
        modeText: context.modeText,
        deposit: { account: context.deposit, availableUSDT: deposit.amount, field: deposit.field },
        trading: { account: context.trading, transferableUSDT: trading.amount, field: trading.field },
        transferNeeded: true,
      };
    } catch (error) {
      return readFailure(label, error);
    }
  }

  async function transfer(args) {
    const exchange = normalizeExchange(args.exchange);
    if (!exchange) return unknownExchange();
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
      scrub,
      now,
    });
    if (answer.transferId)
      {log(`transfer ${answer.transferId}: ${answer.status} (${exchange} ${args.direction})`);}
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

  return { balances: warned(balances), transfer: warned(transfer), status: warned(status), adapterOf, scrub };
}

/** Registration of exchange_balances, exchange_transfer and exchange_transfer_status. */
export function registerTransferTools(server, tools) {
  server.registerTool(
    'exchange_balances',
    {
      description:
        "Read one of the owner's exchange accounts: the detected account mode, the deposit and trading account " +
        'names, the USDT available in the deposit account, the USDT transferable out of the trading account, and ' +
        'whether a transfer between them is needed in this mode. Moves nothing.',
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
