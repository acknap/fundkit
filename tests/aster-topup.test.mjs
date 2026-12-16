// Spec "Hyperliquid and Aster in fundkit" v2, decisions 10 to 13 and 22, criterion 10: the Aster top-up in two transfers
// on anvil (both networks) with a faked Aster, the real signer process, and a restart between the steps.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ASTER_VAULTS } from '../src/aster.mjs';
import { startSigner } from '../src/signer/client.mjs';
import { ASTER_API_TEST_ADDRESS, ASTER_TEST_ADDRESS, body, TEST_KEY_ADDRESS } from './helpers.mjs';
import { walletWorld } from './wallet-world.mjs';

/** An Aster error answer, as Aster sends it. */
const refusal = (code, msg) => ({ status: 400, text: JSON.stringify({ code, msg }) });
const NO_AGENT = refusal(-1000, 'No agent found');
const NO_DEPOSIT = refusal(-5050, 'This function can only be used after deposit');

/**
 * The Aster routes: the deposit-withdraw history from `state.history` (a list or a function of the request), and the
 * balance read before the card from `state.balance` (a USDT balance when absent).
 */
function asterRoutes(state) {
  return {
    'GET /fapi/v3/balance': () => state.balance ?? [{ asset: 'USDT', balance: '1', maxWithdrawAmount: '1' }],
    'POST /fapi/v3/aster/deposit-withdraw-history': () =>
      typeof state.history === 'function' ? state.history() : state.history,
  };
}

const plans = (world, planId) =>
  JSON.parse(fs.readFileSync(path.join(world.stateDir, 'plans', `${planId}.json`), 'utf8'));

async function vaultReceived(world, key) {
  const events = await world.chains[key].usdt.transfers();
  return events.filter(
    (event) => event.args.to.toLowerCase() === ASTER_VAULTS[world.chains[key].network.chainId].toLowerCase(),
  );
}

async function settle(world, key, address) {
  const { client } = world.chains[key].anvil;
  for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
    const [latest, pending] = await Promise.all([
      client.getTransactionCount({ address, blockTag: 'latest' }),
      client.getTransactionCount({ address, blockTag: 'pending' }),
    ]);
    if (latest === pending) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

for (const key of ['bsc', 'arbitrum']) {
  test(`decisions 10, 13, 22 (${key}): two transfers on one network; step 2 only after step 1's receipt; credited names the account`, async (t) => {
    const state = { history: [] };
    const world = await walletWorld(t, { asterRoutes: asterRoutes(state) });
    const order = [];
    const session = await world.open({
      startSigner: async (token) => {
        const signer = await startSigner(token, { env: world.env });
        return {
          ...signer,
          async signTransfer(request) {
            const step = request.wallet === 'aster' ? 2 : 1;
            if (step === 2) {
              // Step 1's receipt shows success when step 2 is signed.
              const step1 = Object.values(order).find((entry) => entry.step === 1);
              const receipt = await world.chains[key].anvil.client.getTransactionReceipt({
                hash: step1.hash,
              });
              order.push({ step, step1Status: receipt.status, to: request.to });
            }
            const signed = await signer.signTransfer(request);
            if (step === 1) order.push({ step, hash: signed.hash, to: request.to });
            return signed;
          },
        };
      },
    });
    const planned = body(
      await session.call('topup_prepare', { exchange: 'aster', amount: '7.5', network: key }),
    );
    assert.equal(planned.status, 'planned', JSON.stringify(planned));
    const { plan } = planned;
    assert.equal(plan.depositAddress.address, ASTER_TEST_ADDRESS);
    assert.deepEqual(
      { kind: plan.route.kind, wallet: plan.route.wallet, vault: plan.route.vault },
      { kind: 'aster', wallet: ASTER_TEST_ADDRESS, vault: ASTER_VAULTS[world.chains[key].network.chainId] },
    );
    assert.equal(plan.route.walletGas.symbol, world.chains[key].network.nativeSymbol);
    assert.equal(plan.token.symbol, 'USDT');
    const confirmed = body(await session.call('topup_confirm', { planId: plan.planId }));
    assert.equal(confirmed.status, 'sent', JSON.stringify(confirmed));
    assert.equal(confirmed.step2.status, 'sent', JSON.stringify(confirmed.step2));
    // The card showed both steps, both recipients and both network fees.
    const [card] = session.cards;
    assert.match(card.message, /in two transfers/);
    assert.match(card.message, /Step 1: hot wallet → your Aster wallet/);
    assert.match(card.message, /Step 2: Aster wallet → Aster vault/);
    assert.ok(card.message.includes(plan.route.vault));
    assert.match(card.message, /\(Aster wallet has /);
    // Step 1 to the Aster wallet first; step 2 signed only after step 1's receipt showed success.
    assert.deepEqual(
      order.map((entry) => entry.step),
      [1, 2],
    );
    assert.equal(order[0].to, ASTER_TEST_ADDRESS);
    assert.equal(order[1].step1Status, 'success');
    await settle(world, key, ASTER_TEST_ADDRESS);
    const toVault = await vaultReceived(world, key);
    assert.equal(toVault.length, 1);
    assert.equal(toVault[0].args.from, ASTER_TEST_ADDRESS);
    assert.equal(toVault[0].args.value, BigInt(plan.amountUnits));
    assert.equal(await world.chains[key].usdt.balanceOf(ASTER_TEST_ADDRESS), 0n);
    const step2Hash = plans(world, plan.planId).step2.tx.hash;
    assert.equal(confirmed.step2.txHash, step2Hash);

    // Decision 22: the history's DEPOSIT entry with step 2's hash.
    const status = async () => body(await session.call('topup_status', { planId: plan.planId }));
    let answer = await status();
    assert.equal(answer.status, 'pending', JSON.stringify(answer));
    const entry = (stateName) => ({
      id: '77',
      type: 'DEPOSIT',
      asset: 'USDT',
      amount: '7.5',
      state: stateName,
      txHash: step2Hash,
      time: 1,
      chainId: world.chains[key].network.chainId,
      accountType: 'perp',
    });
    state.history = [{ ...entry('SUCCESS'), txHash: plans(world, plan.planId).tx.hash }, entry('PROCESSING')];
    answer = await status();
    assert.equal(answer.status, 'pending', JSON.stringify(answer));
    state.history = [entry('FAILED')];
    answer = await status();
    assert.equal(answer.status, 'held');
    state.history = [entry('REFUNDED')];
    answer = await status();
    assert.equal(answer.status, 'unknown');
    state.history = [entry('SUCCESS')];
    answer = await status();
    assert.equal(answer.status, 'credited', JSON.stringify(answer));
    assert.equal(answer.account, 'perp');
    assert.equal(answer.amount, '7.5');
    assert.match(answer.message, /to the perp account/);
    // Never sent again.
    await session.call('topup_confirm', { planId: plan.planId });
    assert.equal((await vaultReceived(world, key)).length, 1);
  });
}

for (const key of ['bsc', 'arbitrum']) {
  test(`decision 22 (${key}): one signed balance read before the card; -1000 refuses the plan, -5050 does not`, async (t) => {
    const state = { history: [], balance: NO_AGENT };
    const world = await walletWorld(t, { asterRoutes: asterRoutes(state) });
    const session = await world.open();
    const args = { exchange: 'aster', amount: '5', network: key };
    const { requests } = world.aster;
    const counts = async () => [
      await world.chains[key].anvil.client.getTransactionCount({ address: TEST_KEY_ADDRESS }),
      await world.chains[key].anvil.client.getTransactionCount({ address: ASTER_TEST_ADDRESS }),
    ];
    const refused = body(await session.call('topup_prepare', args));
    assert.equal(refused.error, 'ASTER_API_WALLET_NOT_APPROVED', JSON.stringify(refused));
    assert.match(
      refused.message,
      /API wallet 0x14dC79964da2C08b23698B3D3cc7Ca32193d9955 is not approved for the account/,
    );
    assert.ok(refused.message.includes(ASTER_TEST_ADDRESS), 'the account is named');
    assert.match(refused.message, /-1000/);
    assert.match(refused.message, /Nothing was sent/);
    assert.equal(refused.nothingSent, true);
    assert.equal(refused.plan, undefined);
    assert.equal(session.cards.length, 0);
    assert.deepEqual(
      fs.readdirSync(path.join(world.stateDir, 'plans')).filter((name) => name.endsWith('.json')),
      [],
    );
    assert.deepEqual(await counts(), [0, 0]);
    // Exactly one request, signed by the API wallet for the Aster wallet's account.
    assert.deepEqual(
      requests.map((request) => `${request.method} ${request.host}${request.path}`),
      ['GET fapi.asterdex.com/fapi/v3/balance'],
    );
    assert.equal(requests[0].query.user, ASTER_TEST_ADDRESS);
    assert.equal(requests[0].query.signer, ASTER_API_TEST_ADDRESS);

    // Any other failed answer is no proof that the API wallet works: no plan either.
    state.balance = { status: 503, text: 'unavailable' };
    const down = body(await session.call('topup_prepare', args));
    assert.equal(down.error, 'EXCHANGE_ERROR', JSON.stringify(down));
    assert.equal(down.nothingSent, true);

    // An account before its first deposit: planned, and both transfers go out after the card.
    state.balance = NO_DEPOSIT;
    requests.length = 0;
    const planned = body(await session.call('topup_prepare', args));
    assert.equal(planned.status, 'planned', JSON.stringify(planned));
    assert.equal(requests.length, 1, 'one read before the card');
    assert.deepEqual(await counts(), [0, 0]);
    const confirmed = body(await session.call('topup_confirm', { planId: planned.plan.planId }));
    assert.equal(confirmed.status, 'sent', JSON.stringify(confirmed));
    assert.equal(confirmed.step2.status, 'sent', JSON.stringify(confirmed.step2));
    assert.equal(requests.length, 1, 'no further balance read');
  });
}

test('decision 11: an Aster wallet without native coin for step 2 refuses the plan; nothing is sent', async (t) => {
  const world = await walletWorld(t, { asterRoutes: asterRoutes({ history: [] }) });
  await world.chains.bsc.anvil.client.setBalance({ address: ASTER_TEST_ADDRESS, value: 0n });
  const session = await world.open();
  const answer = body(
    await session.call('topup_prepare', { exchange: 'aster', amount: '5', network: 'bsc' }),
  );
  assert.equal(answer.error, 'INSUFFICIENT_GAS', JSON.stringify(answer));
  assert.match(answer.message, new RegExp(`Aster wallet ${ASTER_TEST_ADDRESS}`));
  assert.match(answer.message, /BNB Smart Chain/);
  assert.match(answer.message, /network fee of up to [0-9.]+ BNB/);
  assert.equal(answer.nothingSent, true);
  assert.equal(await world.chains.bsc.anvil.client.getTransactionCount({ address: TEST_KEY_ADDRESS }), 0);
  // The plan is planned while the wallet has the coin, and held after the card when it no longer does.
  await world.chains.bsc.anvil.client.setBalance({ address: ASTER_TEST_ADDRESS, value: 10n ** 18n });
  const planned = body(
    await session.call('topup_prepare', { exchange: 'aster', amount: '5', network: 'bsc' }),
  );
  assert.equal(planned.status, 'planned');
  await world.chains.bsc.anvil.client.setBalance({ address: ASTER_TEST_ADDRESS, value: 0n });
  const held = body(await session.call('topup_confirm', { planId: planned.plan.planId }));
  assert.equal(held.error, 'INSUFFICIENT_GAS', JSON.stringify(held));
  assert.equal(held.nothingSent, true);
  assert.equal(await world.chains.bsc.anvil.client.getTransactionCount({ address: TEST_KEY_ADDRESS }), 0);
});

test('decision 13: after a restart between the steps, topup_status performs step 2 exactly once', async (t) => {
  const world = await walletWorld(t, {
    asterRoutes: asterRoutes({ history: [] }),
    asterStepWaitMs: 300,
    arbitrumFault: 'noReceipt',
  });
  const first = await world.open();
  const planned = body(
    await first.call('topup_prepare', { exchange: 'aster', amount: '4', network: 'arbitrum' }),
  );
  const confirmed = body(await first.call('topup_confirm', { planId: planned.plan.planId }));
  assert.equal(confirmed.status, 'sent', JSON.stringify(confirmed));
  // The receipt did not arrive in time: step 2 waits; nothing of it is journaled.
  assert.equal(confirmed.step2.status, 'waiting', JSON.stringify(confirmed.step2));
  assert.equal(plans(world, planned.plan.planId).step2, undefined);
  await first.close();
  // A new server (a restart) on the same journal; the node now shows the receipt.
  world.proxy.fault = null;
  const second = await world.open();
  const answer = body(await second.call('topup_status', { planId: planned.plan.planId }));
  assert.equal(answer.status, 'pending', JSON.stringify(answer));
  assert.equal(answer.step2.status, 'sent');
  for (let i = 0; i < 2; i += 1) {
    const again = body(await second.call('topup_status', { planId: planned.plan.planId }));
    assert.equal(again.step2.txHash, answer.step2.txHash);
  }
  await settle(world, 'arbitrum', ASTER_TEST_ADDRESS);
  assert.equal((await vaultReceived(world, 'arbitrum')).length, 1);
  assert.equal(
    await world.chains.arbitrum.anvil.client.getTransactionCount({ address: ASTER_TEST_ADDRESS }),
    1,
  );
});

test('decision 12: an unknown broadcast of step 1 or of step 2 stays unknown and is never sent again', async (t) => {
  const world = await walletWorld(t, {
    asterRoutes: asterRoutes({ history: [] }),
    asterStepWaitMs: 200,
    arbitrumFault: 'error',
  });
  const session = await world.open();
  const planned = body(
    await session.call('topup_prepare', { exchange: 'aster', amount: '3', network: 'arbitrum' }),
  );
  // Step 1: the node took it but answered an error: unknown with its hash.
  world.proxy.fault = 'error';
  const confirmed = body(await session.call('topup_confirm', { planId: planned.plan.planId }));
  assert.equal(confirmed.status, 'unknown', JSON.stringify(confirmed));
  assert.ok(confirmed.txHash);
  // Step 2 (its receipt shows the arrival) is also answered with an error: unknown, journaled with its hash.
  const step2 = confirmed.step2;
  assert.equal(step2.status, 'unknown', JSON.stringify(step2));
  assert.ok(step2.txHash);
  world.proxy.fault = null;
  const again = body(await session.call('topup_confirm', { planId: planned.plan.planId }));
  assert.equal(again.already, true);
  assert.equal(again.txHash, confirmed.txHash);
  const status = body(await session.call('topup_status', { planId: planned.plan.planId }));
  assert.equal(status.step2.txHash, step2.txHash);
  await settle(world, 'arbitrum', ASTER_TEST_ADDRESS);
  assert.equal(
    await world.chains.arbitrum.anvil.client.getTransactionCount({ address: TEST_KEY_ADDRESS }),
    1,
  );
  assert.equal(
    await world.chains.arbitrum.anvil.client.getTransactionCount({ address: ASTER_TEST_ADDRESS }),
    1,
  );
  assert.equal((await vaultReceived(world, 'arbitrum')).length, 1);
});
