import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { checkRecipient } from '../src/address.mjs';

const CHECKSUMMED = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';

function code(fn) {
  try {
    fn();
  } catch (error) {
    return error.code;
  }
  return 'NO_ERROR';
}

test('lowercase and EIP-55 addresses are accepted and returned checksummed', () => {
  assert.equal(checkRecipient(CHECKSUMMED, NETWORKS.bsc), CHECKSUMMED);
  assert.equal(checkRecipient(CHECKSUMMED.toLowerCase(), NETWORKS.bsc), CHECKSUMMED);
  assert.equal(checkRecipient(`0x${CHECKSUMMED.slice(2).toUpperCase()}`, NETWORKS.arbitrum), CHECKSUMMED);
});

test('bad checksum, wrong length, zero address, contract itself and junk are refused', () => {
  const badChecksum = CHECKSUMMED.replace('aAeb', 'AaEb');
  assert.equal(
    code(() => checkRecipient(badChecksum, NETWORKS.bsc)),
    'ADDRESS_CHECKSUM',
  );
  assert.equal(
    code(() => checkRecipient(CHECKSUMMED.slice(0, 41), NETWORKS.bsc)),
    'ADDRESS_INVALID',
  );
  assert.equal(
    code(() => checkRecipient(`${CHECKSUMMED}00`, NETWORKS.bsc)),
    'ADDRESS_INVALID',
  );
  assert.equal(
    code(() => checkRecipient('0x0000000000000000000000000000000000000000', NETWORKS.bsc)),
    'ADDRESS_ZERO',
  );
  assert.equal(
    code(() => checkRecipient(NETWORKS.bsc.usdt, NETWORKS.bsc)),
    'ADDRESS_IS_CONTRACT',
  );
  assert.equal(
    code(() => checkRecipient(NETWORKS.arbitrum.usdt.toLowerCase(), NETWORKS.arbitrum)),
    'ADDRESS_IS_CONTRACT',
  );
  for (const junk of [` ${CHECKSUMMED}`, 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb', '', null, 42]) {
    assert.equal(
      code(() => checkRecipient(junk, NETWORKS.bsc)),
      'ADDRESS_INVALID',
      String(junk),
    );
  }
});
