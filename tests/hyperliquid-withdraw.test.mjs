// Spec "Hyperliquid and Aster in fundkit" v2, decisions 5 (b), 15 and 19, criterion 8: the Hyperliquid withdrawal with
// a faked exchange (the pinned ccxt client on a local transport) and a faked chain, signed by the real signer process.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recoverTypedDataAddress } from 'viem';
import { WITHDRAW_DOMAIN, WITHDRAW_TYPES, withdrawMessage } from '../src/hyperliquid.mjs';
import { Journal } from '../src/journal.mjs';
import { NETWORKS } from '../src/networks.mjs';
import { startSigner } from '../src/signer/client.mjs';
import { createWithdrawalAdapter } from '../src/withdrawals/index.mjs';
import { confirmWithdrawal, prepareWithdrawal, withdrawalStatus } from '../src/withdrawals/run.mjs';
import {
  HYPERLIQUID_TEST_ADDRESS,
  startFakeDoppler,
  TEST_KEY,
  TEST_KEY_ADDRESS,
  testToken,
  WALLET_TEST_SECRETS,
} from './helpers.mjs';
import { fakeChain, receiptPaying } from './withdraw-rig.mjs';
import { lostAnswer, wiredWallet } from './wired-wallet.mjs';

const USDC = NETWORKS.arbitrum.coins.USDC.contract;
const ARB_TX = `0x${'4e'.repeat(32)}`;

async function rig(t, { exchange } = {}) {
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { HOT_WALLET_PRIVATE_KEY: TEST_KEY, ...WALLET_TEST_SECRETS },
  });
  t.after(() => doppler.close());
  const signer = await startSigner(token, { env: { FUNDKIT_DOPPLER_API: doppler.url } });
  t.after(() => signer.close());
  const journal = new Journal(fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-hl-withdraw-')));
  const state = { mode: 'unifiedAccount', total: '50.0', ledger: [], posts: [] };
  const { client, requests } = await wiredWallet('hyperliquid', {
    'POST /info': (request) => {
      const { type } = request.body;
      if (type === 'userAbstraction') return JSON.stringify(state.mode);
      if (type === 'spotClearinghouseState') {
        return { balances: [{ coin: 'USDC', token: 0, total: state.total, hold: '0.0' }] };
      }
      if (type === 'clearinghouseState') return { withdrawable: state.total };
      if (type === 'userNonFundingLedgerUpdates') return state.ledger;
      throw new Error(`unexpected ${type}`);
    },
    'POST /exchange': (request) => {
      state.posts.push({
        request,
        record: JSON.parse(JSON.stringify(journal.listWithdrawals().map((entry) => entry.record))),
      });
      return (exchange ?? (() => ({ status: 'ok', response: { type: 'default' } })))(request);
    },
  });
  const wallet = { address: HYPERLIQUID_TEST_ADDRESS, signer: async () => signer, now: Date.now };
  const adapter = createWithdrawalAdapter('hyperliquid', client, wallet);
  const receipts = {};
  const makeChain = fakeChain({ receipts });
  const run = {
    state,
    requests,
    journal,
    receipts,
    prepare: (amount) =>
      prepareWithdrawal({ adapter, journal, exchange: 'hyperliquid', hotWallet: TEST_KEY_ADDRESS, amount }),
    confirm: (withdrawalId) =>
      confirmWithdrawal({
        journal,
        withdrawalId,
        adapterFor: async () => ({ adapter }),
        ask: async () => 'approved',
        hotWallet: async () => signer.address,
        makeChain,
      }),
    status: (withdrawalId) =>
      withdrawalStatus({ journal, withdrawalId, adapterFor: async () => ({ adapter }), makeChain }),
  };
  return run;
}

test('decision 19: an amount of 1 USDC or less is refused; the plan is in USDC on Arbitrum One with the 1 USDC fee', async (t) => {
  const run = await rig(t);
  for (const amount of ['1', '0.5', '1.000000']) {
    const answer = await run.prepare(amount);
    assert.equal(answer.error, 'WITHDRAW_BELOW_MINIMUM', `${amount}: ${JSON.stringify(answer)}`);
    assert.equal(answer.nothingWithdrawn, true);
  }
  const planned = await run.prepare('3');
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  const { plan } = planned;
  assert.deepEqual(plan.token, { symbol: 'USDC', contract: USDC, decimals: 6 });
  assert.equal(plan.network.key, 'arbitrum');
  assert.equal(plan.fee, '1');
  assert.equal(plan.feeMode, 'deducted');
  assert.equal(plan.debit, '4');
  assert.equal(plan.hotWallet, TEST_KEY_ADDRESS);
  // The withdrawal is refused when the balance mode is not readable (decision 16).
  run.state.mode = 'portfolioMargin';
  const refused = await run.prepare('3');
  assert.equal(refused.error, 'BALANCE_UNREADABLE');
  assert.match(refused.message, /portfolioMargin/);
});

test('decision 19: journaled before the one POST; withdraw3 to the hot wallet; pending, then arrived on the receipt', async (t) => {
  const run = await rig(t);
  const planned = await run.prepare('3');
  const sent = await run.confirm(planned.withdrawalId);
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  assert.equal(run.state.posts.length, 1);
  const [{ request, record }] = run.state.posts;
  // The record was journaled (state `journaled`, with the action's time) before the POST.
  assert.equal(record[0].state, 'journaled');
  const time = Number(record[0].clientId);
  assert.ok(Number.isSafeInteger(time));
  const { action, nonce, signature } = request.body;
  assert.deepEqual(action, {
    type: 'withdraw3',
    hyperliquidChain: 'Mainnet',
    signatureChainId: '0x66eee',
    amount: '4',
    time,
    destination: TEST_KEY_ADDRESS,
  });
  assert.equal(nonce, time);
  const recovered = await recoverTypedDataAddress({
    domain: WITHDRAW_DOMAIN,
    types: WITHDRAW_TYPES,
    primaryType: 'HyperliquidTransaction:Withdraw',
    message: withdrawMessage({ amount: '4', destination: TEST_KEY_ADDRESS, time }),
    signature: { r: signature.r, s: signature.s, v: BigInt(signature.v) },
  });
  assert.equal(recovered, HYPERLIQUID_TEST_ADDRESS);

  // Pending until the ledger lists the withdraw with nonce time x 1000.
  let answer = await run.status(planned.withdrawalId);
  assert.equal(answer.status, 'pending', JSON.stringify(answer));
  assert.match(answer.lastCheck, /no withdraw with nonce/);
  run.state.ledger = [
    {
      time: time + 5,
      hash: `0x${'aa'.repeat(32)}`,
      delta: { type: 'withdraw', usdc: '3.0', nonce: (time + 1) * 1000, fee: '1.0' },
    },
  ];
  assert.equal((await run.status(planned.withdrawalId)).status, 'pending');
  run.state.ledger.push({
    time: time + 240_000,
    hash: ARB_TX,
    delta: { type: 'withdraw', usdc: '3.0', nonce: time * 1000, fee: '1.0' },
  });
  // Listed, but the Arbitrum transaction is not mined on this node: still pending.
  answer = await run.status(planned.withdrawalId);
  assert.equal(answer.status, 'pending', JSON.stringify(answer));
  // A receipt that does not pay the hot wallet is not an arrival.
  run.receipts[ARB_TX] = receiptPaying({
    token: USDC,
    to: HYPERLIQUID_TEST_ADDRESS,
    value: 3_000_000n,
    hash: ARB_TX,
  });
  answer = await run.status(planned.withdrawalId);
  assert.equal(answer.status, 'unknown', JSON.stringify(answer));
  // The receipt that pays the hot wallet: arrived, with the arrived amount and the fee.
  run.receipts[ARB_TX] = receiptPaying({
    token: USDC,
    to: TEST_KEY_ADDRESS,
    value: 3_000_000n,
    hash: ARB_TX,
  });
  answer = await run.status(planned.withdrawalId);
  assert.equal(answer.status, 'arrived', JSON.stringify(answer));
  assert.equal(answer.arrivedAmount, '3');
  assert.equal(answer.exchangeFee, '1.0');
  assert.match(answer.message, /3 USDC arrived in the hot wallet/);
  assert.equal(run.state.posts.length, 1, 'one POST');
});

test('decision 19: a lost answer is unknown; exactly one POST is ever made; the ledger entry still proves it', async (t) => {
  const run = await rig(t, { exchange: lostAnswer });
  const planned = await run.prepare('5');
  const sent = await run.confirm(planned.withdrawalId);
  assert.equal(sent.status, 'unknown', JSON.stringify(sent));
  assert.notEqual(sent.nothingWithdrawn, true);
  assert.equal((await run.confirm(planned.withdrawalId)).status, 'unknown');
  assert.equal((await run.status(planned.withdrawalId)).status, 'unknown');
  assert.equal(run.state.posts.length, 1);
  const time = Number(run.journal.readWithdrawal(planned.withdrawalId).record.clientId);
  run.state.ledger = [
    {
      time: time + 1000,
      hash: ARB_TX,
      delta: { type: 'withdraw', usdc: '5.0', nonce: time * 1000, fee: '1.0' },
    },
  ];
  run.receipts[ARB_TX] = receiptPaying({
    token: USDC,
    to: TEST_KEY_ADDRESS,
    value: 5_000_000n,
    hash: ARB_TX,
  });
  const answer = await run.status(planned.withdrawalId);
  assert.equal(answer.status, 'arrived', JSON.stringify(answer));
  assert.equal(run.state.posts.length, 1);
});

test('decision 19: {"status":"err"} is the documented refusal: nothing was withdrawn; another answer is unknown', async (t) => {
  const refused = await rig(t, {
    exchange: () => ({ status: 'err', response: 'Insufficient balance for withdrawal' }),
  });
  const planned = await refused.prepare('3');
  const answer = await refused.confirm(planned.withdrawalId);
  assert.equal(answer.status, 'refused', JSON.stringify(answer));
  assert.equal(answer.nothingWithdrawn, true);
  assert.match(answer.message, /Insufficient balance for withdrawal/);
  const odd = await rig(t, { exchange: () => ({ status: 'maybe' }) });
  const plannedOdd = await odd.prepare('3');
  assert.equal((await odd.confirm(plannedOdd.withdrawalId)).status, 'unknown');
});
