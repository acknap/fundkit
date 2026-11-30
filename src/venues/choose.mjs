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
  const reasons = [];
  for (const key of NETWORK_ORDER) {
    const network = NETWORKS[key];
    const status = await venue.networkStatus(network);
    if (status.enabled) return { network, status };
    reasons.push(status.reason);
  }
  throw hold(
    'NO_NETWORK_ENABLED',
    `${venue.label} has USDT deposits disabled on every supported network: ${reasons.join('; ')}`,
  );
}
