// Spec "Hyperliquid and Aster in fundkit" v2, decision 18, criterion 7: the Hyperliquid top-up by one Circle CCTP
// transaction, on anvil with the USDC and CctpExtension stand-ins at their real addresses, and faked Circle, HyperEVM and
// Hyperliquid answers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseTransaction } from 'viem';
import { decodeDepositCall } from '../src/cctp.mjs';
import { startSigner } from '../src/signer/client.mjs';
import { body, HYPERLIQUID_TEST_ADDRESS, TEST_KEY_ADDRESS } from './helpers.mjs';
import { circleMessage, ledgerSend, mintReceipt, walletWorld } from './wallet-world.mjs';

const json = (status, payload) => ({ status, text: JSON.stringify(payload) });

async function prepare(session, args) {
  return body(await session.call('topup_prepare', { exchange: 'hyperliquid', ...args }));
}

function record(world, planId) {
  return JSON.parse(fs.readFileSync(path.join(world.stateDir, 'plans', `${planId}.json`), 'utf8'));
}

test('decision 18 (e): an amount below 2 USDC is refused; nothing is planned', async (t) => {
  const world = await walletWorld(t);
  const session = await world.open();
  const answer = await prepare(session, { amount: '1.99' });
  assert.equal(answer.error, 'BELOW_DEPOSIT_MINIMUM', JSON.stringify(answer));
  assert.match(answer.message, /2 USDC/);
  assert.deepEqual(
    fs.readdirSync(path.join(world.stateDir, 'plans')).filter((f) => f.endsWith('.json')),
    [],
  );
});

test('decision 18 (d): the plan is refused when the Circle fee entry is missing, has a minimumFee, or is above 1 USDC', async (t) => {
  const world = await walletWorld(t);
  const session = await world.open();
  const cases = [
    [[{ finalityThreshold: 2000, minimumFee: 0, forwardFee: { med: 200000 } }], 'CCTP_FEE_UNREADABLE'],
    [[{ finalityThreshold: 1000, minimumFee: 1, forwardFee: { med: 200000 } }], 'CCTP_FEE_REFUSED'],
    [[{ finalityThreshold: 1000, minimumFee: 0, forwardFee: { med: 1000001 } }], 'CCTP_FEE_REFUSED'],
    [[{ finalityThreshold: 1000, minimumFee: 0, forwardFee: { medium: 200000 } }], 'CCTP_FEE_UNREADABLE'],
  ];
  for (const [entries, code] of cases) {
    world.scenario.fees = () => json(200, entries);
    const answer = await prepare(session, { amount: '6' });
    assert.equal(answer.error, code, JSON.stringify(answer));
    assert.equal(answer.nothingSent, true);
  }
  world.scenario.fees = () => json(503, { message: 'unavailable' });
  assert.equal((await prepare(session, { amount: '6' })).error, 'CCTP_FEE_UNREADABLE');
  // An amount that does not exceed the fee is refused too (here a fee of 1 USDC and an amount of 1 USDC is below the
  // 2 USDC minimum, so a 2 USDC amount with the largest fee still plans).
  world.scenario.fees = () =>
    json(200, [{ finalityThreshold: 1000, minimumFee: 0, forwardFee: { med: 1000000 } }]);
  const largest = await prepare(session, { amount: '2' });
  assert.equal(largest.status, 'planned', JSON.stringify(largest));
  assert.equal(largest.plan.route.creditedAtMost, '1');
  assert.deepEqual(
    fs.readdirSync(path.join(world.stateDir, 'plans')).filter((f) => f.endsWith('.json')).length,
    1,
  );
});

test('decision 18: one CCTP transaction, journaled before signing, sent once; credited only when the four proofs agree', async (t) => {
  const world = await walletWorld(t);
  const seenAtSigning = [];
  let planId = null;
  const session = await world.open({
    startSigner: async (token) => {
      const signer = await startSigner(token, { env: world.env });
      return {
        ...signer,
        async signCctpDeposit(request) {
          seenAtSigning.push(record(world, planId));
          return signer.signCctpDeposit(request);
        },
      };
    },
  });
  const planned = await prepare(session, { amount: '6' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  // Decision 8: every text of the plan result, `next` included, names the plan's coin.
  assert.match(planned.next, /hot-wallet USDC balance/);
  assert.doesNotMatch(JSON.stringify(planned), /USDT/);
  const { plan } = planned;
  planId = plan.planId;
  assert.deepEqual(plan.token, {
    symbol: 'USDC',
    contract: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    decimals: 6,
  });
  assert.equal(plan.network.key, 'arbitrum');
  assert.equal(plan.depositAddress.address, HYPERLIQUID_TEST_ADDRESS);
  assert.equal(plan.route.kind, 'cctp');
  assert.equal(plan.route.recipient, HYPERLIQUID_TEST_ADDRESS);
  assert.equal(plan.route.maxFee, '0.2');
  assert.equal(plan.route.maxFeeUnits, '200000');
  assert.equal(plan.route.creditedAtMost, '5.8');
  assert.equal(plan.thenToTrading, undefined);

  const confirmed = body(await session.call('topup_confirm', { planId }));
  assert.equal(confirmed.status, 'sent', JSON.stringify(confirmed));
  assert.match(confirmed.message, /6 USDC sent to Hyperliquid/);
  // The card: one transaction, the amount, the maximum fee, the Hyperliquid wallet, the amount credited at most.
  const [card] = session.cards;
  assert.match(
    card.message,
    /Send 6 USDC to your Hyperliquid account by Circle CCTP: one transaction on Arbitrum One/,
  );
  assert.match(card.message, /Circle fee up to 0\.2 USDC: at most 5\.8 USDC is credited/);
  assert.ok(card.message.includes(HYPERLIQUID_TEST_ADDRESS));
  assert.match(card.message, /One on-chain transaction only \(Circle CCTP\)/);
  // Journaled before signing: the nonce reservation was durable when the signer was asked; nothing signed yet.
  assert.equal(seenAtSigning.length, 1);
  assert.equal(seenAtSigning[0].state, 'prepared');
  assert.equal(seenAtSigning[0].nonceReservation.planId, planId);
  assert.equal(seenAtSigning[0].tx, undefined);
  // On chain: exactly one deposit, from the hot wallet, of the plan's amount.
  const deposits = await world.cctp.cctp.deposits();
  assert.equal(deposits.length, 1);
  assert.equal(deposits[0].args.depositor, TEST_KEY_ADDRESS);
  assert.equal(deposits[0].args.batchSize, 6_000_000n);
  assert.equal(deposits[0].args.destinationDomain, 19);
  assert.equal(await world.cctp.usdc.balanceOf(TEST_KEY_ADDRESS), 14_000_000n);
  const journaled = record(world, planId);
  assert.equal(journaled.state, 'broadcast');
  const { raw, hash } = journaled.tx;
  assert.equal(confirmed.txHash, hash);

  const status = async () => body(await session.call('topup_status', { planId }));
  // Circle has not indexed it yet: pending.
  let answer = await status();
  assert.equal(answer.status, 'pending', JSON.stringify(answer));
  assert.equal(answer.proofs.arbitrum, 'success');
  // Circle: pending_confirmations is pending, with what Circle reports.
  world.scenario.messages = () =>
    json(200, {
      messages: [
        circleMessage(raw, {
          status: 'pending_confirmations',
          forwardState: null,
          forwardTxHash: null,
          delayReason: 'insufficient_fee',
        }),
      ],
    });
  answer = await status();
  assert.equal(answer.status, 'pending');
  assert.equal(answer.circle.status, 'pending_confirmations');
  assert.equal(answer.circle.delayReason, 'insufficient_fee');
  // Complete and forwarded, but the HyperEVM receipt is not there yet: pending.
  world.scenario.messages = () => json(200, { messages: [circleMessage(raw)] });
  answer = await status();
  assert.equal(answer.status, 'pending');
  assert.equal(answer.proofs.circle, 'complete');
  // The mint on HyperEVM, but no ledger entry yet: pending.
  world.scenario.hyperEvm.receipts[`0x${'51'.repeat(32)}`] = mintReceipt({ minted: 5_800_000n });
  answer = await status();
  assert.equal(answer.status, 'pending');
  assert.equal(answer.proofs.hyperEvm, 'success');
  // The ledger send: credited, with the amount and the fee; the entry is journaled as this plan's.
  const blockMs = Number(world.scenario.hyperEvm.blockTime) * 1000;
  world.scenario.ledger = [ledgerSend({ amount: '5.8', time: blockMs + 400 })];
  answer = await status();
  assert.equal(answer.status, 'credited', JSON.stringify(answer));
  assert.equal(answer.amount, '5.8');
  assert.equal(answer.fee, '0.2');
  assert.match(answer.message, /5\.8 USDC credited to the Hyperliquid wallet/);
  assert.equal(record(world, planId).hyperCore.ledgerHash, `0x${'83'.repeat(32)}`);
  // Read again: still credited (its own claim); nothing was sent again.
  assert.equal((await status()).status, 'credited');
  const again = body(await session.call('topup_confirm', { planId }));
  assert.equal(again.already, true);
  assert.equal((await world.cctp.cctp.deposits()).length, 1);

  // A second plan of the same amount: the same ledger entry is claimed by the first plan, so it is not credited.
  const second = await prepare(session, { amount: '6' });
  assert.equal(body(await session.call('topup_confirm', { planId: second.plan.planId })).status, 'sent');
  const secondRaw = record(world, second.plan.planId).tx.raw;
  world.scenario.messages = (hashOf) =>
    json(200, { messages: [circleMessage(hashOf === hash ? raw : secondRaw)] });
  const claimed = body(await session.call('topup_status', { planId: second.plan.planId }));
  assert.equal(claimed.status, 'unknown', JSON.stringify(claimed));
  assert.match(claimed.message, /already claimed/);
});

test('decision 18 (f): an unknown broadcast stays unknown and is never sent again', async (t) => {
  const world = await walletWorld(t, { arbitrumFault: 'error' });
  const session = await world.open();
  const planned = await prepare(session, { amount: '6' });
  const sent = body(await session.call('topup_confirm', { planId: planned.plan.planId }));
  assert.equal(sent.status, 'unknown', JSON.stringify(sent));
  assert.ok(sent.txHash);
  world.proxy.fault = null;
  const again = body(await session.call('topup_confirm', { planId: planned.plan.planId }));
  assert.equal(again.status, 'unknown');
  assert.equal(again.already, true);
  assert.equal(again.txHash, sent.txHash);
  // The node took it once (the proxy forwarded it before answering an error): one deposit, one nonce used.
  assert.equal((await world.cctp.cctp.deposits()).length, 1);
  assert.equal(
    await world.chains.arbitrum.anvil.client.getTransactionCount({ address: TEST_KEY_ADDRESS }),
    1,
  );
});

test('decision 18 (h): a reverted Arbitrum receipt that Circle lists nothing for is failed', async (t) => {
  const world = await walletWorld(t);
  await world.cctp.cctp.setFailing(true);
  const session = await world.open();
  const planned = await prepare(session, { amount: '6' });
  const sent = body(await session.call('topup_confirm', { planId: planned.plan.planId }));
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  const answer = body(await session.call('topup_status', { planId: planned.plan.planId }));
  assert.equal(answer.status, 'failed', JSON.stringify(answer));
  assert.equal(answer.proofs.arbitrum, 'reverted');
  assert.equal(await world.cctp.usdc.balanceOf(TEST_KEY_ADDRESS), 20_000_000n);
  // Circle listing a message for a reverted receipt contradicts it: unknown.
  const { raw } = record(world, planned.plan.planId).tx;
  world.scenario.messages = () => json(200, { messages: [circleMessage(raw)] });
  assert.equal(body(await session.call('topup_status', { planId: planned.plan.planId })).status, 'unknown');
});

test('decision 18 (c): the journaled deposit is the one decision 18 describes, recipient from the Hyperliquid key', async (t) => {
  const world = await walletWorld(t);
  const session = await world.open();
  const planned = await prepare(session, { amount: '6.5' });
  body(await session.call('topup_confirm', { planId: planned.plan.planId }));
  const { raw } = record(world, planned.plan.planId).tx;
  const { deposit } = decodeDepositCall(parseTransaction(raw).data);
  assert.equal(deposit.amount, 6_500_000n);
  assert.equal(deposit.maxFee, 200_000n);
  assert.ok(deposit.hookData.toLowerCase().includes(HYPERLIQUID_TEST_ADDRESS.slice(2).toLowerCase()));
});
