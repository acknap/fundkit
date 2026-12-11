import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeKey, sameHash } from '../src/venues/common.mjs';
import { createVenue } from '../src/venues/index.mjs';

const HASH = `0x${'ab'.repeat(32)}`;

test('sameHash: case-insensitive, with an optional 0x prefix on either side', () => {
  assert.equal(sameHash(HASH, HASH), true);
  assert.equal(sameHash(HASH.toUpperCase().replace('0X', '0x'), HASH), true);
  assert.equal(sameHash(HASH.slice(2), HASH), true, 'exchange value without 0x');
  assert.equal(sameHash(HASH, HASH.slice(2)), true, 'our value without 0x');
  assert.equal(sameHash(`0X${HASH.slice(2).toUpperCase()}`, HASH), true);
  assert.equal(sameHash(` ${HASH.slice(2)} `, HASH), true);
  assert.equal(sameHash(`0x${'cd'.repeat(32)}`, HASH), false);
  assert.equal(sameHash('', HASH), false);
  assert.equal(sameHash('0x', '0x'), false);
  assert.equal(sameHash(undefined, HASH), false);
  assert.equal(sameHash(null, null), false);
});

// Repair round 1, item 7: a ccxt AuthenticationError can mean a wrong key, secret or passphrase, a
// server IP missing from the key's whitelist, or a missing permission; the hold names all of them,
// with the exchange's own permission (and the passphrase only where the exchange has one).
const authError = () => Object.assign(new Error('denied'), { name: 'AuthenticationError' });

test('probeKey: an authentication error names every cause: credentials, IP whitelist, permission', async () => {
  const held = await probeKey('Gate', 'the "Wallet" read permission', async () => {
    throw authError();
  }).catch((error) => error);
  assert.equal(held.code, 'KEY_CANNOT_READ');
  assert.match(held.message, /API key or secret is wrong/);
  assert.doesNotMatch(held.message, /passphrase/);
  assert.match(held.message, /IP address is not on the key's IP whitelist/);
  assert.match(held.message, /lacks the "Wallet" read permission/);
  const withPassphrase = await probeKey(
    'OKX',
    'the "Read" permission',
    async () => {
      throw authError();
    },
    { passphrase: true },
  ).catch((error) => error);
  assert.match(withPassphrase.message, /API key, secret or passphrase is wrong/);
  // Any other failure is left to the caller.
  const other = Object.assign(new Error('x'), { name: 'NetworkError' });
  assert.equal(
    await probeKey('Gate', 'x', async () => {
      throw other;
    }).catch((error) => error),
    other,
  );
});

test('keyCheck of every slice-2 exchange names its permission, the IP whitelist and its credentials', async () => {
  const permissions = {
    okx: [/"Read" permission/, true],
    gate: [/"Wallet" read permission/, false],
    // Phase B, decision 8: the key also needs the transfer permission, so it is no longer called read-only.
    bitget: [/wallet read permission/, true],
    kucoin: [/"General" permission/, true],
    mexc: [/SPOT_WITHDRAW_READ/, false],
    whitebit: [/main-account\/history/, false],
  };
  for (const [exchange, [permission, passphrase]] of Object.entries(permissions)) {
    const client = new Proxy(
      {},
      {
        get: () => async () => {
          throw authError();
        },
      },
    );
    const held = await createVenue(exchange, client)
      .keyCheck()
      .catch((error) => error);
    assert.equal(held.code, 'KEY_CANNOT_READ', exchange);
    assert.match(held.message, permission, exchange);
    assert.match(held.message, /IP whitelist/, exchange);
    assert.match(
      held.message,
      passphrase ? /secret or passphrase is wrong/ : /key or secret is wrong/,
      exchange,
    );
  }
});
