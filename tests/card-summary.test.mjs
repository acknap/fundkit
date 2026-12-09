// Spec v4, D-C3 (criterion 14): the confirmation card starts with a three-line summary, then one empty
// line, a line `Details:`, and every line the card had before, unchanged and in the same order.
//
// The OLD_* texts below are what `cardText` produced at cfc3e68 (before D-C3) for these exact plans;
// everything after `Details:` must stay byte-identical to them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardText } from '../src/card.mjs';
import { NETWORKS } from '../src/networks.mjs';
import { buildPlan, planHash } from '../src/plan.mjs';

const ADDRESS = '0xE9005D3c2b7f4A1e0d9C8B7a6F5e4D3c2B1a24BB';
const NOW = Date.parse('2026-12-09T10:00:00.000Z');

/** A Gate plan on `network`, with a fixed plan id so its hash (and the card) is deterministic. */
function plan(network, { memo = null, gas = true } = {}) {
  const built = buildPlan({
    exchange: 'gate',
    exchangeLabel: 'Gate',
    network,
    hotWallet: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    deposit: {
      address: ADDRESS,
      source: 'Gate GET /wallet/deposit_address',
      readAt: '2026-12-09T10:00:00.000Z',
    },
    amount: '2',
    amountUnits: 2n * 10n ** BigInt(network.decimals),
    balance: '5',
    gas: {
      symbol: network.nativeSymbol,
      balance: '0.001768593042635314',
      estimatedFee: '0.000002091',
      enough: true,
    },
    minimum: { known: true, value: '1', field: 'min_deposit_amount' },
    now: NOW,
  });
  built.planId = 'tp-0123456789abcdef0123456789abcdef';
  built.depositAddress.memo = memo;
  // A plan journaled before spec v3 has no hotWalletGas key at all.
  if (!gas) delete built.hotWalletGas;
  built.hash = planHash(built);
  return built;
}

const FOOTER =
  'One on-chain transfer only. The network fee is paid in the native coin from the hot wallet. ' +
  'Declining or closing this card sends nothing.';

const OLD_BSC = [
  'Confirm top-up tp-0123456789abcdef0123456789abcdef (valid until 2026-12-09T10:15:00.000Z)',
  'From hot wallet: 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  'To: your Gate account (gate)',
  'Network: BNB Smart Chain (BEP20), chain id 56',
  'Token: USDT contract 0x55d398326f99059fF775485246999027B3197955 (18 decimals)',
  'Deposit address: 0xE9005D3c2b7f4A1e0d9C8B7a6F5e4D3c2B1a24BB',
  '  read from: Gate GET /wallet/deposit_address',
  '  read at (UTC): 2026-12-09T10:00:00.000Z',
  '  memo/tag: none',
  'Amount: 2 USDT (2000000000000000000 token units)',
  'Hot-wallet USDT balance on BNB Smart Chain (BEP20): 5 USDT',
  'Hot-wallet BNB on BNB Smart Chain: 0.001768593042635314 BNB; network fee up to 0.000002091 BNB',
  'Destination deposit minimum: 1 USDT (min_deposit_amount).',
  'Created: 2026-12-09T10:00:00.000Z; expires: 2026-12-09T10:15:00.000Z',
  'Plan hash: sha256:65c9129b69fddb3227808a0d5a3c35b8e9c54a1cec847ee86d524a1faad70b8c',
  FOOTER,
].join('\n');

const OLD_BSC_MEMO = [
  'Confirm top-up tp-0123456789abcdef0123456789abcdef (valid until 2026-12-09T10:15:00.000Z)',
  'From hot wallet: 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  'To: your Gate account (gate)',
  'Network: BNB Smart Chain (BEP20), chain id 56',
  'Token: USDT contract 0x55d398326f99059fF775485246999027B3197955 (18 decimals)',
  'Deposit address: 0xE9005D3c2b7f4A1e0d9C8B7a6F5e4D3c2B1a24BB',
  '  read from: Gate GET /wallet/deposit_address',
  '  read at (UTC): 2026-12-09T10:00:00.000Z',
  '  memo/tag: 104729',
  'Amount: 2 USDT (2000000000000000000 token units)',
  'Hot-wallet USDT balance on BNB Smart Chain (BEP20): 5 USDT',
  'Hot-wallet BNB on BNB Smart Chain: 0.001768593042635314 BNB; network fee up to 0.000002091 BNB',
  'Destination deposit minimum: 1 USDT (min_deposit_amount).',
  'Created: 2026-12-09T10:00:00.000Z; expires: 2026-12-09T10:15:00.000Z',
  'Plan hash: sha256:d0307f272ff0a4db0243620cfdbd2dd76f955f5dbf94bf6ff9efef708f7a1a34',
  FOOTER,
].join('\n');

const OLD_ARBITRUM = [
  'Confirm top-up tp-0123456789abcdef0123456789abcdef (valid until 2026-12-09T10:15:00.000Z)',
  'From hot wallet: 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  'To: your Gate account (gate)',
  'Network: Arbitrum One, chain id 42161',
  'Token: USDT contract 0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9 (6 decimals)',
  'Deposit address: 0xE9005D3c2b7f4A1e0d9C8B7a6F5e4D3c2B1a24BB',
  '  read from: Gate GET /wallet/deposit_address',
  '  read at (UTC): 2026-12-09T10:00:00.000Z',
  '  memo/tag: none',
  'Amount: 2 USDT (2000000 token units)',
  'Hot-wallet USDT balance on Arbitrum One: 5 USDT',
  'Hot-wallet ETH on Arbitrum One: 0.001768593042635314 ETH; network fee up to 0.000002091 ETH',
  'Destination deposit minimum: 1 USDT (min_deposit_amount).',
  'Created: 2026-12-09T10:00:00.000Z; expires: 2026-12-09T10:15:00.000Z',
  'Plan hash: sha256:f53490f6c4a7199f5fbd8274639a32525f8fbc7866e656772f3ea74138ba2ca6',
  FOOTER,
].join('\n');

const OLD_ARBITRUM_NO_GAS = [
  'Confirm top-up tp-0123456789abcdef0123456789abcdef (valid until 2026-12-09T10:15:00.000Z)',
  'From hot wallet: 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  'To: your Gate account (gate)',
  'Network: Arbitrum One, chain id 42161',
  'Token: USDT contract 0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9 (6 decimals)',
  'Deposit address: 0xE9005D3c2b7f4A1e0d9C8B7a6F5e4D3c2B1a24BB',
  '  read from: Gate GET /wallet/deposit_address',
  '  read at (UTC): 2026-12-09T10:00:00.000Z',
  '  memo/tag: none',
  'Amount: 2 USDT (2000000 token units)',
  'Hot-wallet USDT balance on Arbitrum One: 5 USDT',
  'Destination deposit minimum: 1 USDT (min_deposit_amount).',
  'Created: 2026-12-09T10:00:00.000Z; expires: 2026-12-09T10:15:00.000Z',
  'Plan hash: sha256:2ccd5ccc4dfb94cdda0abf83f40aca971d04cfb379fb0dce975ee06e1bb9347f',
  FOOTER,
].join('\n');

/** Asserts the card is `summary`, an empty line, `Details:`, then `oldCard` byte for byte. */
function assertCard(card, summary, oldCard) {
  const lines = card.split('\n');
  assert.deepEqual(lines.slice(0, summary.length), summary);
  assert.equal(lines[summary.length], '');
  assert.equal(lines[summary.length + 1], 'Details:');
  const head = `${[...summary, '', 'Details:'].join('\n')}\n`;
  assert.ok(card.startsWith(head), card);
  assert.equal(card.slice(head.length), oldCard);
}

test('criterion 14 (bsc): the card starts with the three summary lines, then an empty line, Details: and the old card unchanged', () => {
  assertCard(
    cardText(plan(NETWORKS.bsc)),
    [
      'Send 2 USDT to your Gate account',
      'Network: BNB Smart Chain (BEP20) · deposit address 0xE9005D…24BB',
      'Network fee up to 0.000002091 BNB (hot wallet has 0.001768593042635314 BNB)',
    ],
    OLD_BSC,
  );
});

test('criterion 14 (arbitrum): the card starts with the three summary lines, then an empty line, Details: and the old card unchanged', () => {
  assertCard(
    cardText(plan(NETWORKS.arbitrum)),
    [
      'Send 2 USDT to your Gate account',
      'Network: Arbitrum One · deposit address 0xE9005D…24BB',
      'Network fee up to 0.000002091 ETH (hot wallet has 0.001768593042635314 ETH)',
    ],
    OLD_ARBITRUM,
  );
});

test('criterion 14 (memo): a deposit address with a memo ends summary line 2 with " · memo <memo>"', () => {
  assertCard(
    cardText(plan(NETWORKS.bsc, { memo: '104729' })),
    [
      'Send 2 USDT to your Gate account',
      'Network: BNB Smart Chain (BEP20) · deposit address 0xE9005D…24BB · memo 104729',
      'Network fee up to 0.000002091 BNB (hot wallet has 0.001768593042635314 BNB)',
    ],
    OLD_BSC_MEMO,
  );
});

test('criterion 14 (no hotWalletGas): a plan journaled before v3 has a two-line summary', () => {
  assertCard(
    cardText(plan(NETWORKS.arbitrum, { gas: false })),
    ['Send 2 USDT to your Gate account', 'Network: Arbitrum One · deposit address 0xE9005D…24BB'],
    OLD_ARBITRUM_NO_GAS,
  );
});
