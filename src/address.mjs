// Recipient checks for EVM deposit addresses read from an exchange.

import { getAddress } from 'viem';
import { hold } from './errors.mjs';

const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO = /^0x0{40}$/i;

/**
 * The checksummed form of `address` when it is a usable recipient on `network`; otherwise a hold.
 * All-lowercase and all-uppercase hex carry no checksum (EIP-55); mixed case must match it.
 */
export function checkRecipient(address, network) {
  if (typeof address !== 'string' || !HEX_ADDRESS.test(address)) {
    throw hold('ADDRESS_INVALID', 'the exchange returned a deposit address that is not an EVM address');
  }
  const body = address.slice(2);
  const checksummed = getAddress(address.toLowerCase());
  const unchecked = body === body.toLowerCase() || body === body.toUpperCase();
  if (!unchecked && checksummed !== address) {
    throw hold('ADDRESS_CHECKSUM', 'the exchange returned a deposit address with a wrong EIP-55 checksum');
  }
  if (ZERO.test(address)) throw hold('ADDRESS_ZERO', 'the exchange returned the zero address');
  if (address.toLowerCase() === network.usdt.toLowerCase()) {
    throw hold(
      'ADDRESS_IS_CONTRACT',
      'the exchange returned the USDT contract itself, not a deposit address',
    );
  }
  // Spec "Hyperliquid and Aster in fundkit" v2, decision 7: no token contract of the network is a recipient.
  for (const [symbol, coin] of Object.entries(network.coins ?? {})) {
    if (address.toLowerCase() === coin.contract.toLowerCase()) {
      throw hold(
        'ADDRESS_IS_CONTRACT',
        `the recipient is the ${symbol} contract itself, not a deposit address`,
      );
    }
  }
  return checksummed;
}
