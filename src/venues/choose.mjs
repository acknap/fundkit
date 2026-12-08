// Which network a top-up uses: the one the owner named, else the first configured network whose
// USDT deposit is enabled on the destination account by a live read.

import { hold } from '../errors.mjs';
import { NETWORKS, NETWORK_ORDER, normalizeNetwork } from '../networks.mjs';

/** {network, status} for the top-up, or a hold with the exact reason. */
export async function chooseNetwork(venue, requested) {
  if (requested !== null && requested !== undefined && requested !== '') {
    const key = normalizeNetwork(requested);
    if (!key) {
      throw hold(
        'NETWORK_UNSUPPORTED',
        `network ${JSON.stringify(requested)} is not supported; use one of: ${NETWORK_ORDER.join(', ')}`,
      );
    }
    const network = NETWORKS[key];
    const status = await venue.networkStatus(network);
    if (!status.enabled) throw hold('DEPOSIT_DISABLED', status.reason);
    return { network, status };
  }
  // Default choice: a network the account does not list, has disabled or marks busy is skipped;
  // a read failure or malformed data (any other hold or error) stops the choice.
  const reasons = [];
  for (const key of NETWORK_ORDER) {
    const network = NETWORKS[key];
    let status;
    try {
      status = await venue.networkStatus(network);
    } catch (error) {
      if (error?.code !== 'NETWORK_NOT_LISTED') throw error;
      reasons.push(`${network.label}: not listed (${error.message})`);
      continue;
    }
    if (status.enabled) return { network, status };
    reasons.push(`${network.label}: ${status.reason}`);
  }
  throw hold(
    'NO_NETWORK_ENABLED',
    `${venue.label} has no supported network with USDT deposits open on this account: ${reasons.join('; ')}`,
  );
}
