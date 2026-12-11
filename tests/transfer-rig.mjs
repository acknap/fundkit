// Test rig for the transfer adapters (Phase B): a real pinned ccxt client on a local transport
// (tests/wired.mjs), the exchange's transfer adapter, and a journal in a temporary state directory.
// No request leaves the process.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Journal } from '../src/journal.mjs';
import { createTransferAdapter } from '../src/transfers/index.mjs';
import { executeTransfer, transferStatus } from '../src/transfers/run.mjs';
import { wiredVenue } from './wired.mjs';

/** An exchange error answer: HTTP `status` with a JSON body. */
export const answer = (status, payload) => ({ status, text: JSON.stringify(payload) });

/** A route handler that takes the request, then loses the response (the connection drops). */
export const lost = () => {
  throw new TypeError('fetch failed: socket hang up');
};

/**
 * `routes` as for wiredVenue; a route may be swapped later through `rig.routes`. Returns {client, adapter,
 * journal, requests, routes, transfer(direction, amount, options), status(transferId), sent(method, path)}.
 */
export async function transferRig(exchange, routes, { stateDir } = {}) {
  // wiredVenue looks each route up when the request arrives, so tests may change `rig.routes` later.
  const table = { ...routes };
  const { client, requests } = await wiredVenue(exchange, table);
  // The local transport answers at once; ccxt's client-side throttle would only slow the tests down.
  client.enableRateLimit = false;
  const dir = stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-transfer-rig-'));
  const journal = new Journal(dir);
  const adapter = createTransferAdapter(exchange, client);
  return {
    client,
    adapter,
    journal,
    stateDir: dir,
    requests,
    routes: table,
    transfer: (direction, amount, options = {}) =>
      executeTransfer({ adapter, journal, exchange, direction, amount, ...options }),
    status: (transferId) => transferStatus({ journal, transferId, adapterFor: async () => ({ adapter }) }),
    /** Every request to `method path`, with its query and body parameters merged. */
    sent: (method, pathname) =>
      requests
        .filter((request) => request.method === method && request.path === pathname)
        .map((request) => ({ ...request.query, ...(request.body ?? {}) })),
  };
}
