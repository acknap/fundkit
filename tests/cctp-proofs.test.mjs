// Spec "Hyperliquid and Aster in fundkit" v2, decision 18 (g), (h), criterion 7: `credited` only when the four proofs
// agree; `pending` or `unknown` when any one is missing or disagrees; `failed` only for a reverted receipt that Circle
// lists nothing for. Sources are faked here; tests/hyperliquid-topup.test.mjs runs the same proofs over MCP and anvil.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { proveCredit } from '../src/cctp-proofs.mjs';
import {
  addressWord,
  CCTP_EXTENSION,
  CCTP_FORWARDER,
  CORE_DEPOSIT_WALLET,
  encodeDepositCall,
  forwardHookData,
} from '../src/cctp.mjs';
import { ASTER_TEST_ADDRESS, HYPERLIQUID_TEST_ADDRESS, TEST_KEY } from './helpers.mjs';
import { circleMessage, ledgerSend, mintReceipt } from './wallet-world.mjs';

const FORWARD = `0x${'51'.repeat(32)}`;
const BLOCK_MS = 1797000000000;

async function signedDeposit(recipient = HYPERLIQUID_TEST_ADDRESS, amount = 6_000_000n) {
  const forwarder = addressWord(CCTP_FORWARDER);
  const data = encodeDepositCall(
    {
      amount,
      authValidAfter: 0n,
      authValidBefore: 1n,
      authNonce: `0x${'11'.repeat(32)}`,
      v: 27,
      r: `0x${'22'.repeat(32)}`,
      s: `0x${'33'.repeat(32)}`,
    },
    {
      amount,
      destinationDomain: 19,
      mintRecipient: forwarder,
      destinationCaller: forwarder,
      maxFee: 200_000n,
      minFinalityThreshold: 1000,
      hookData: forwardHookData(recipient),
    },
  );
  const raw = await privateKeyToAccount(TEST_KEY).signTransaction({
    chainId: 42161,
    type: 'eip1559',
    nonce: 0,
    to: CCTP_EXTENSION,
    data,
    gas: 400_000n,
    maxFeePerGas: 1n,
    maxPriorityFeePerGas: 0n,
  });
  return { raw, hash: keccak256(raw) };
}

/** The four sources answering a credited deposit; `change` edits them per case. */
async function sources(change = {}) {
  const { raw, hash } = await signedDeposit();
  const world = {
    receipt: { transactionHash: hash, status: 'success', blockNumber: 5n },
    circle: { listed: true, messages: [circleMessage(raw)] },
    mint: mintReceipt({ hash: FORWARD, minted: 5_800_000n }),
    blockTime: BigInt(BLOCK_MS / 1000),
    ledger: [ledgerSend({ amount: '5.8', time: BLOCK_MS + 300 })],
    ...change,
  };
  return {
    hash,
    raw,
    args: {
      hash,
      recipient: HYPERLIQUID_TEST_ADDRESS,
      amountUnits: '6000000',
      arbitrum: { receipt: async () => world.receipt, transaction: async () => world.transaction ?? null },
      hyperEvm: {
        receipt: async (wanted) => (wanted === FORWARD ? world.mint : null),
        block: async () => ({ timestamp: world.blockTime }),
      },
      circle: {
        messages: async () => (world.circle instanceof Error ? Promise.reject(world.circle) : world.circle),
      },
      ledger: async () => world.ledger,
    },
  };
}

test('decision 18 (g): the four proofs agree: credited, with the credited amount, the fee and the ledger entry', async () => {
  const { args } = await sources();
  const proof = await proveCredit(args);
  assert.equal(proof.state, 'credited', proof.reason);
  assert.deepEqual(proof.proofs, {
    arbitrum: 'success',
    circle: 'complete',
    hyperEvm: 'success',
    ledger: 'credited',
  });
  assert.equal(proof.credit.amount, '5.8');
  assert.equal(proof.credit.fee, '0.2');
  assert.equal(proof.credit.ledgerHash, `0x${'83'.repeat(32)}`);
  assert.equal(proof.circle.eventNonce, `0x${'5d'.repeat(32)}`);
});

test('decision 18 (g): each proof missing is pending', async () => {
  const missing = [
    [{ receipt: null, transaction: { blockNumber: null } }, 'arbitrum'],
    [{ circle: { listed: false, http: 404 } }, 'circle'],
    [{ circle: { listed: true, messages: [] } }, 'circle'],
    [{ mint: null }, 'hyperEvm'],
    [{ ledger: [] }, 'ledger'],
  ];
  for (const [change, part] of missing) {
    const { args } = await sources(change);
    const proof = await proveCredit(args);
    assert.equal(proof.state, 'pending', `${part}: ${proof.reason}`);
  }
  const { raw } = await signedDeposit();
  for (const overrides of [
    { status: 'pending_confirmations', forwardState: null, forwardTxHash: null },
    { forwardState: 'PENDING', forwardTxHash: null },
  ]) {
    const { args } = await sources({ circle: { listed: true, messages: [circleMessage(raw, overrides)] } });
    const proof = await proveCredit(args);
    assert.equal(proof.state, 'pending', proof.reason);
    assert.equal(proof.circle.status, overrides.status ?? 'complete');
  }
});

test('decision 18 (g): each proof that disagrees is unknown, never credited', async () => {
  const { raw } = await signedDeposit();
  const cases = [
    [
      'wrong recipient',
      { mint: mintReceipt({ hash: FORWARD, minted: 5_800_000n, recipient: ASTER_TEST_ADDRESS }) },
      /recipient is not the Hyperliquid wallet/,
    ],
    [
      'wrong destination',
      { mint: mintReceipt({ hash: FORWARD, minted: 5_800_000n, destination: 1 }) },
      /destination is 1, not 0/,
    ],
    [
      'nonce mismatch',
      { mint: mintReceipt({ hash: FORWARD, minted: 5_800_000n, nonce: `0x${'77'.repeat(32)}` }) },
      /nonce is not Circle's eventNonce/,
    ],
    [
      'mint reverted',
      { mint: mintReceipt({ hash: FORWARD, minted: 5_800_000n, status: 'reverted' }) },
      /did not succeed/,
    ],
    [
      'wrong amount in the ledger',
      { ledger: [ledgerSend({ amount: '5.7', time: BLOCK_MS + 300 })] },
      /no send of 5\.8 USDC/,
    ],
    [
      'ledger entry before the window',
      { ledger: [ledgerSend({ amount: '5.8', time: BLOCK_MS - 5_001 })] },
      /outside/,
    ],
    [
      'ledger entry after the window',
      { ledger: [ledgerSend({ amount: '5.8', time: BLOCK_MS + 120_001 })] },
      /outside/,
    ],
    [
      'ledger entry from another sender',
      { ledger: [ledgerSend({ amount: '5.8', time: BLOCK_MS, user: ASTER_TEST_ADDRESS })] },
      /no send/,
    ],
    [
      'two matching ledger entries',
      {
        ledger: [
          ledgerSend({ amount: '5.8', time: BLOCK_MS }),
          ledgerSend({ amount: '5.8', time: BLOCK_MS + 1, hash: `0x${'84'.repeat(32)}` }),
        ],
      },
      /2 matching/,
    ],
    [
      'Circle burns another amount',
      {
        circle: {
          listed: true,
          messages: [
            {
              ...circleMessage(raw),
              decodedMessage: {
                ...circleMessage(raw).decodedMessage,
                decodedMessageBody: {
                  ...circleMessage(raw).decodedMessage.decodedMessageBody,
                  amount: '7000000',
                },
              },
            },
          ],
        },
      },
      /not the plan's/,
    ],
    [
      'Circle forwards for another wallet',
      {
        circle: {
          listed: true,
          messages: [
            {
              ...circleMessage(raw),
              decodedMessage: {
                ...circleMessage(raw).decodedMessage,
                decodedMessageBody: {
                  ...circleMessage(raw).decodedMessage.decodedMessageBody,
                  hookData: forwardHookData(ASTER_TEST_ADDRESS),
                },
              },
            },
          ],
        },
      },
      /hookData/,
    ],
    [
      'Circle forward failed',
      { circle: { listed: true, messages: [circleMessage(raw, { forwardState: 'FAILED' })] } },
      /FAILED/,
    ],
    [
      'two Circle messages',
      { circle: { listed: true, messages: [circleMessage(raw), circleMessage(raw)] } },
      /2 messages/,
    ],
    [
      'Circle unreadable',
      { circle: Object.assign(new Error('down'), { code: 'CIRCLE_UNAVAILABLE' }) },
      /Circle API could not be read/,
    ],
  ];
  for (const [name, change, reason] of cases) {
    const { args } = await sources(change);
    const proof = await proveCredit(args);
    assert.notEqual(proof.state, 'credited', name);
    assert.ok(['pending', 'unknown'].includes(proof.state), name);
    assert.match(proof.reason, reason, name);
  }
  // A matching entry another record claimed is unknown; this record's own claim is still its own.
  const { args } = await sources();
  assert.equal((await proveCredit({ ...args, claimed: new Set([`0x${'83'.repeat(32)}`]) })).state, 'unknown');
  assert.equal(
    (
      await proveCredit({
        ...args,
        claimed: new Set([`0x${'83'.repeat(32)}`]),
        ownClaim: `0x${'83'.repeat(32)}`,
      })
    ).state,
    'credited',
  );
});

test('decision 18 (h): a reverted receipt is failed only while Circle lists no message for it', async () => {
  const reverted = { receipt: { status: 'reverted', blockNumber: 5n } };
  let { args } = await sources({ ...reverted, circle: { listed: false, http: 404 } });
  assert.equal((await proveCredit(args)).state, 'failed');
  ({ args } = await sources(reverted));
  assert.equal((await proveCredit(args)).state, 'unknown');
  ({ args } = await sources({ ...reverted, circle: new Error('down') }));
  assert.equal((await proveCredit(args)).state, 'unknown');
});

test('decision 18 (g): the ledger entry is a send from CoreDepositWallet', () => {
  assert.equal(CORE_DEPOSIT_WALLET, '0x6B9E773128f453f5c2C60935Ee2DE2CBc5390A24');
});
