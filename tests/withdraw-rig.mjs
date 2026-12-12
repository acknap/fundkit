// Test rig for the withdrawal adapters (Phase C): a real pinned ccxt client on a local transport
// (tests/wired.mjs), the exchange's withdrawal adapter, a journal in a temporary state directory, a card that
// answers as told, and a fake chain (or a real one on anvil). No request leaves the process.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Journal } from '../src/journal.mjs';
import { createWithdrawalAdapter } from '../src/withdrawals/index.mjs';
import { confirmWithdrawal, prepareWithdrawal, withdrawalStatus } from '../src/withdrawals/run.mjs';
import { wiredVenue } from './wired.mjs';

export const HOT_WALLET = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
export const TX = `0x${'ab'.repeat(32)}`;

/** An exchange error answer: HTTP `status` with a JSON body. */
export const answer = (status, payload) => ({ status, text: JSON.stringify(payload) });

/** A route handler that takes the request, then loses the response (the connection drops). */
export const lost = () => {
  throw new TypeError('fetch failed: socket hang up');
};

/**
 * A fake chain: `receipts` maps a hash to a receipt (absent: not mined; a function: called); `fail` makes every
 * read fail as an unreachable RPC does.
 */
export function fakeChain({ receipts = {}, fail = false } = {}) {
  return () => ({
    async checkChainId() {
      if (fail) {
        throw Object.assign(new Error('could not read the chain id (fetch failed)'), {
          code: 'RPC_UNAVAILABLE',
        });
      }
    },
    async receipt(hash) {
      const entry = receipts[hash];
      return typeof entry === 'function' ? entry() : (entry ?? null);
    },
  });
}

/** A receipt of `status` whose logs hold one USDT Transfer of `value` (bigint) to `to` from `token`. */
export function receiptPaying({ token, to, value, status = 'success', hash = TX }) {
  const topic = (address) => `0x${'0'.repeat(24)}${address.slice(2).toLowerCase()}`;
  return {
    status,
    transactionHash: hash,
    blockNumber: 7n,
    logs: [
      {
        address: token,
        topics: [
          '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
          topic('0x0000000000000000000000000000000000000abc'),
          topic(to),
        ],
        data: `0x${value.toString(16).padStart(64, '0')}`,
      },
    ],
  };
}

/**
 * `routes` as for wiredVenue (looked up when the request arrives, so tests may change `rig.routes` later).
 * Returns {client, adapter, journal, requests, routes, prepare(args), confirm(id, options), status(id, options),
 * sent(method, path)}.
 */
export async function withdrawRig(exchange, routes, { stateDir } = {}) {
  const table = { ...routes };
  const { client, requests } = await wiredVenue(exchange, table);
  client.enableRateLimit = false;
  const dir = stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-withdraw-rig-'));
  const journal = new Journal(dir);
  const adapter = createWithdrawalAdapter(exchange, client);
  const rig = {
    client,
    adapter,
    journal,
    stateDir: dir,
    requests,
    routes: table,
    chain: fakeChain(),
    prepare: (args = {}) =>
      prepareWithdrawal({ adapter, journal, exchange, hotWallet: HOT_WALLET, amount: '10', ...args }),
    confirm: (withdrawalId, { card = 'approved', hotWallet = HOT_WALLET, now } = {}) =>
      confirmWithdrawal({
        journal,
        withdrawalId,
        adapterFor: async () => ({ adapter }),
        ask: async () => card,
        hotWallet: async () => hotWallet,
        makeChain: rig.chain,
        ...(now ? { now } : {}),
      }),
    status: (withdrawalId) =>
      withdrawalStatus({
        journal,
        withdrawalId,
        adapterFor: async () => ({ adapter }),
        makeChain: rig.chain,
      }),
    /** Every request to `method path`, with its query and body parameters merged. */
    sent: (method, pathname) =>
      requests
        .filter((request) => request.method === method && request.path === pathname)
        .map((request) => ({ ...request.query, ...(request.body ?? {}) })),
  };
  return rig;
}

/** Prepare and approve in one go; returns {planned, sent}. */
export async function prepareAndSend(rig, args = {}, options = {}) {
  const planned = await rig.prepare(args);
  if (!planned.withdrawalId) return { planned, sent: null };
  const sent = await rig.confirm(planned.withdrawalId, options);
  return { planned, sent };
}
