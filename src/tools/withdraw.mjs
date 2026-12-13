// withdraw_prepare, withdraw_confirm and withdraw_status (Phase C): USDT from an exchange's deposit account to
// the owner's own hot wallet. No tool takes an address: the destination is the hot wallet as the signer process
// reports it (EIP-55), recorded in the plan and checked again just before the send (decision 2).

import { getAddress } from 'viem';
import { z } from 'zod';
import { askApproval } from '../card.mjs';
import { EXCHANGE_CHOICES, normalizeExchange } from '../credentials/exchanges.mjs';
import { redact } from '../log.mjs';
import { jsonResult } from '../result.mjs';
import { DECIMAL } from '../venues/common.mjs';
import { WITHDRAW_APPROVE_LABEL, withdrawalCardText } from '../withdrawals/plan.mjs';
import { inspectWithdrawal, isWithdrawalId } from '../withdrawals/record.mjs';
import { confirmWithdrawal, prepareWithdrawal, withdrawalStatus } from '../withdrawals/run.mjs';

/** Where the owner's procedure for a damaged withdrawal record is documented. */
const DAMAGED_WITHDRAWAL = 'docs/troubleshooting.md, section "A damaged withdrawal record"';

/**
 * The warning every withdrawal result carries while withdrawals/ holds a damaged record (never a plan or a
 * transfer record: they have their own warnings), or null.
 */
export function withdrawalWarning(journal) {
  let entries;
  try {
    entries = journal.listWithdrawals();
  } catch (error) {
    return {
      damagedRecords: [],
      unblock: DAMAGED_WITHDRAWAL,
      message: `the withdrawal journal ${journal.withdrawalsDir} could not be listed (${error.code ?? error.message}), so damaged withdrawal records cannot be ruled out.`,
    };
  }
  const damagedRecords = [];
  for (const entry of entries) {
    const info = inspectWithdrawal(entry);
    if (info.trusted) continue;
    damagedRecords.push({ file: info.file, damage: info.damage, unverified: info.unverified });
  }
  if (damagedRecords.length === 0) return null;
  return {
    damagedRecords,
    unblock: DAMAGED_WITHDRAWAL,
    message:
      `the withdrawal journal in ${journal.withdrawalsDir} holds ${damagedRecords.length === 1 ? 'a damaged record' : `${damagedRecords.length} damaged records`}: ` +
      `${damagedRecords.map((record) => record.file).join(', ')}. fundkit never sends such a withdrawal; it may have been ` +
      `sent, so check the exchange's withdrawal history. Other withdrawals are not affected: ${DAMAGED_WITHDRAWAL}.`,
  };
}

/**
 * The three withdrawal tools. Options: server (the McpServer, for the card), credentials (the CredentialSession),
 * journal, adapterFor(exchange, keys) -> withdrawal adapter, makeChain(network) -> chain reads, log, now.
 */
export function createWithdrawTools({
  server,
  credentials,
  journal,
  adapterFor,
  makeChain,
  log,
  now = Date.now,
}) {
  const scrub = (text) => redact(String(text), credentials.values());

  /** The exchange's withdrawal adapter, or the credentials-needed answer (as the other tools give it). */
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

  /** The hot wallet's address as the running signer reports it (EIP-55), or null when no signer runs. */
  async function hotWallet() {
    const signer = await credentials.ensureSigner();
    if (!signer || typeof signer.address !== 'string') return null;
    return getAddress(signer.address);
  }

  function signerMissing(exchange, resume) {
    return {
      error: 'HOT_WALLET_LOCKED',
      hold: true,
      nothingWithdrawn: true,
      message:
        'fundkit takes the destination from its hot-wallet signer, which reads the key from Doppler, and no signer ' +
        'runs now. Connect the Doppler Service Token first, even if the exchange keys were entered manually.',
      then: {
        tool: 'fundkit_credentials',
        arguments: { provider: 'doppler', exchanges: [exchange], resume },
      },
      resume,
      next: 'Call `then` now (it opens one private card for the Doppler Service Token).',
    };
  }

  async function prepare(args) {
    const exchange = normalizeExchange(args.exchange);
    if (!exchange) {
      return {
        error: 'UNKNOWN_EXCHANGE',
        hold: true,
        message: `exchange must be one of: ${EXCHANGE_CHOICES}`,
        nothingWithdrawn: true,
      };
    }
    const requested = {
      exchange: args.exchange,
      amount: args.amount,
      ...(args.network === undefined ? {} : { network: args.network }),
    };
    if (typeof args.amount !== 'string' || !DECIMAL.test(args.amount)) {
      return {
        error: 'AMOUNT_INVALID',
        hold: true,
        message: `the amount ${JSON.stringify(args.amount ?? null)} is not a plain decimal number such as "2" or "10.5" ("max" is not supported for withdrawals). Nothing was withdrawn.`,
        nothingWithdrawn: true,
      };
    }
    const resume = { tool: 'withdraw_prepare', arguments: requested };
    const { adapter, needed } = await adapterOf(exchange, resume);
    if (needed) return needed;
    const address = await hotWallet();
    if (!address) return signerMissing(exchange, resume);
    const answer = await prepareWithdrawal({
      adapter,
      journal,
      exchange,
      amount: args.amount,
      network: args.network,
      hotWallet: address,
      makeChain,
      scrub,
      now,
    });
    if (answer.withdrawalId) {
      log(`withdrawal ${answer.withdrawalId}: planned (${exchange} ${answer.plan.network.key})`);
    }
    return answer;
  }

  async function confirm({ withdrawalId }, { signal } = {}) {
    if (!isWithdrawalId(withdrawalId)) {
      return {
        error: 'WITHDRAWAL_UNKNOWN',
        message: 'that is not a fundkit withdrawal id (wd-<32 hex digits>)',
      };
    }
    const answer = await confirmWithdrawal({
      journal,
      withdrawalId,
      adapterFor: (exchange) =>
        adapterOf(exchange, { tool: 'withdraw_confirm', arguments: { withdrawalId } }),
      ask: (plan) =>
        askApproval(server, plan, {
          now: now(),
          signal,
          log,
          clock: now,
          text: withdrawalCardText(plan),
          approveLabel: WITHDRAW_APPROVE_LABEL,
        }),
      hotWallet,
      makeChain,
      scrub,
      now,
    });
    log(`withdrawal ${withdrawalId}: ${answer.status ?? answer.error}`);
    return answer;
  }

  async function status({ withdrawalId }) {
    if (!isWithdrawalId(withdrawalId)) {
      return {
        error: 'WITHDRAWAL_UNKNOWN',
        message: 'that is not a fundkit withdrawal id (wd-<32 hex digits>)',
      };
    }
    return withdrawalStatus({
      journal,
      withdrawalId,
      adapterFor: (exchange) => adapterOf(exchange, { tool: 'withdraw_status', arguments: { withdrawalId } }),
      makeChain,
      scrub,
      now,
    });
  }

  /** `tool` with the withdrawal journal warning added to every result (never the plan or transfer warnings). */
  const warned =
    (tool) =>
    async (...args) => {
      let answer;
      try {
        answer = await tool(...args);
      } catch (error) {
        const message = scrub(error?.message ?? String(error));
        log(`withdrawal call failed: ${message}`);
        answer = { error: 'EXCHANGE_ERROR', message: `the call failed: ${message}` };
      }
      const warning = withdrawalWarning(journal);
      return warning ? { ...answer, journalWarning: warning } : answer;
    };

  return { prepare: warned(prepare), confirm: warned(confirm), status: warned(status), scrub };
}

/** Registration of withdraw_prepare, withdraw_confirm and withdraw_status. */
export function registerWithdrawTools(server, tools) {
  server.registerTool(
    'withdraw_prepare',
    {
      description:
        "Plan a withdrawal (USDT; USDC for Hyperliquid) from the owner's exchange account to the fundkit hot wallet; " +
        'an Aster withdrawal pays the Aster wallet first, which then sends what arrived to the hot wallet (the only ' +
        'destination; there is no address input). Reads the account mode, the network configuration (enabled, fee, ' +
        'minimum, precision) and the available USDT. Returns a plan (expires in 15 minutes) or a hold with the exact ' +
        'reason. The amount is what must arrive; the exchange fee comes on top. Sends nothing.',
      inputSchema: {
        exchange: z.string().describe(EXCHANGE_CHOICES),
        amount: z
          .string()
          .describe(
            'Exact decimal amount (USDT; USDC for Hyperliquid) that must arrive, e.g. "2" or "10.5" (no "max")',
          ),
        network: z
          .string()
          .optional()
          .describe('bsc or arbitrum; omit to use the first one with withdrawals enabled'),
      },
    },
    async (args) => jsonResult(await tools.prepare(args)),
  );
  server.registerTool(
    'withdraw_confirm',
    {
      description:
        'Open the one confirmation card for a prepared withdrawal. Only if the owner approves it: check the expiry, ' +
        'read the fee and the available USDT again, check the hot-wallet address, journal the withdrawal and send it ' +
        'to the exchange exactly once. A repeated call never sends again. Call it alone, never in the same batch as ' +
        "other tool calls; the card stays open until the plan's expiresAt.",
      inputSchema: { withdrawalId: z.string() },
    },
    async (args, extra) => jsonResult(await tools.confirm(args, { signal: extra?.signal })),
  );
  server.registerTool(
    'withdraw_status',
    {
      description:
        'The state of one withdrawal (wd-...): prepared, declined, held, refused, pending, failed, arrived (the ' +
        "exchange's success and the USDT transfer to the hot wallet read on chain) or unknown. Never sends anything.",
      inputSchema: { withdrawalId: z.string() },
    },
    async (args) => jsonResult(await tools.status(args)),
  );
}
