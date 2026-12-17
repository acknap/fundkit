// Spec "Hyperliquid and Aster in fundkit" v3, decisions 2 and 3, criterion 9: without ASTER_API_WALLET_PRIVATE_KEY every
// tool call for Aster answers CREDENTIALS_NEEDED, names that secret, and plans, signs and sends nothing; over MCP with
// the real signer process, anvil and a faked Aster.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ASTER_API_TEST_KEY,
  ASTER_TEST_ADDRESS,
  body,
  connect,
  FAKE_KEYS,
  TEST_KEY_ADDRESS,
} from './helpers.mjs';
import { walletWorld } from './wallet-world.mjs';
import { lostAnswer } from './wired-wallet.mjs';

const SECRET = 'ASTER_API_WALLET_PRIVATE_KEY';

const ROUTES = {
  'GET /api/v3/account': { balances: [{ asset: 'USDT', free: '50', locked: '0' }] },
  'GET /fapi/v3/balance': [{ asset: 'USDT', balance: '300', maxWithdrawAmount: '300' }],
  'POST /fapi/v3/asset/wallet/transfer': lostAnswer,
  'POST /fapi/v3/aster/user-withdraw-info': {
    userRemainingDailyLimit: '9000',
    balances: {
      USDT: {
        chainBalances: { 56: { perpMaxWithdrawAmount: '300', chainLimit: '800', withdrawFee: '0.5' } },
      },
    },
  },
  'POST /fapi/v3/aster/user-withdraw': { withdrawId: '9', hash: `0x${'a6'.repeat(32)}` },
  'POST /fapi/v3/aster/deposit-withdraw-history': [],
};

/** Every journal file of the world, by name, with its text. */
function journalFiles(stateDir) {
  return Object.fromEntries(
    ['plans', 'transfers', 'withdrawals'].flatMap((dir) => {
      const full = path.join(stateDir, dir);
      if (!fs.existsSync(full)) return [];
      return fs
        .readdirSync(full)
        .filter((name) => name.endsWith('.json'))
        .map((name) => [`${dir}/${name}`, fs.readFileSync(path.join(full, name), 'utf8')]);
    }),
  );
}

async function sentCounts(world) {
  const counts = [];
  for (const key of ['bsc', 'arbitrum']) {
    for (const address of [TEST_KEY_ADDRESS, ASTER_TEST_ADDRESS]) {
      counts.push(await world.chains[key].anvil.client.getTransactionCount({ address, blockTag: 'pending' }));
    }
  }
  return counts;
}

function assertNamesSecret(answer, what) {
  assert.equal(answer.error, 'CREDENTIALS_NEEDED', `${what}: ${JSON.stringify(answer)}`);
  assert.match(answer.message, new RegExp(`${SECRET} is not in the Doppler config`), what);
  // The key goes into Doppler, not to the Aster site the message names for the approval.
  assert.match(answer.message, /Add it to the Doppler config/, what);
  assert.deepEqual(answer.missingSecrets, [SECRET], what);
  assert.equal(answer.secretStep, undefined, what);
  assert.equal(answer.choiceStep, undefined, what);
  assert.equal(answer.plan, undefined, what);
}

test('decisions 2, 3: without the Aster API wallet key every Aster tool answers CREDENTIALS_NEEDED and names it; nothing is requested, signed or sent', async (t) => {
  const world = await walletWorld(t, {
    asterRoutes: ROUTES,
    asterStepWaitMs: 200,
    arbitrumFault: 'noReceipt',
  });
  // With the key: a top-up between its steps, a prepared top-up, an unknown transfer, a prepared and a sent withdrawal.
  const first = await world.open();
  const call = async (session, name, args) => body(await session.call(name, args));
  const topup = { exchange: 'aster', amount: '3', network: 'arbitrum' };
  const between = await call(first, 'topup_prepare', topup);
  const step1 = await call(first, 'topup_confirm', { planId: between.plan.planId });
  assert.equal(step1.status, 'sent', JSON.stringify(step1));
  assert.equal(step1.step2.status, 'waiting');
  const prepared = await call(first, 'topup_prepare', { ...topup, network: 'bsc' });
  const move = { exchange: 'aster', direction: 'to_trading', amount: '1' };
  const unknown = await call(first, 'exchange_transfer', move);
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  const take = { exchange: 'aster', amount: '5', network: 'bsc' };
  const waiting = await call(first, 'withdraw_prepare', take);
  const pending = await call(first, 'withdraw_prepare', take);
  const sent = await call(first, 'withdraw_confirm', { withdrawalId: pending.withdrawalId });
  assert.equal(sent.status, 'pending', JSON.stringify(sent));
  await first.close();

  // The key leaves Doppler, and the node now shows step 1's receipt: step 2 could be signed on the chain.
  delete world.doppler.secrets[SECRET];
  world.proxy.fault = null;
  const second = await world.open();
  const requests = world.aster.requests.length;
  const counts = await sentCounts(world);
  const files = journalFiles(world.stateDir);
  for (const [name, args] of [
    ['exchange_balances', { exchange: 'aster' }],
    ['exchange_transfer', move],
    ['exchange_transfer_status', { transferId: unknown.transferId }],
    ['topup_prepare', topup],
    ['topup_confirm', { planId: prepared.plan.planId }],
    ['topup_status', { planId: between.plan.planId }],
    ['withdraw_prepare', take],
    ['withdraw_confirm', { withdrawalId: waiting.withdrawalId }],
    ['withdraw_status', { withdrawalId: pending.withdrawalId }],
  ]) {
    assertNamesSecret(await call(second, name, args), name);
  }
  assert.equal(world.aster.requests.length, requests, 'no Aster request was made');
  assert.deepEqual(await sentCounts(world), counts, 'nothing was sent on either chain');
  assert.deepEqual(journalFiles(world.stateDir), files, 'nothing was planned or journaled');
  assert.equal(second.cards.length, 0, 'no card was shown');
  // The other exchanges are served as before.
  const hyperliquid = await call(second, 'exchange_balances', { exchange: 'hyperliquid' });
  assert.equal(hyperliquid.deposit.availableUSDC, '100', JSON.stringify(hyperliquid));
  const binance = await second.app.credentials.keysFor('binance');
  assert.equal(binance.apiKey, FAKE_KEYS.BINANCE_APIKEY);

  // The key added to Doppler again is found by the next call, and topup_status then performs step 2 once.
  world.doppler.secrets[SECRET] = ASTER_API_TEST_KEY;
  const status = await call(second, 'topup_status', { planId: between.plan.planId });
  assert.equal(status.step2?.status, 'sent', JSON.stringify(status));
});

test('decision 3: the answer names exactly the Aster secrets that are missing or refused', async (t) => {
  const world = await walletWorld(t, { asterRoutes: ROUTES });
  delete world.doppler.secrets[SECRET];
  delete world.doppler.secrets.ASTER_WALLET_PRIVATE_KEY;
  const session = await world.open();
  const balances = async (on = session) => body(await on.call('exchange_balances', { exchange: 'aster' }));
  const both = await balances();
  assert.equal(both.error, 'CREDENTIALS_NEEDED');
  assert.deepEqual(both.missingSecrets, ['ASTER_WALLET_PRIVATE_KEY', SECRET]);
  assert.match(
    both.message,
    /ASTER_WALLET_PRIVATE_KEY and ASTER_API_WALLET_PRIVATE_KEY are not in the Doppler/,
  );
  world.doppler.secrets[SECRET] = ASTER_API_TEST_KEY;
  const one = await balances();
  assert.deepEqual(one.missingSecrets, ['ASTER_WALLET_PRIVATE_KEY']);
  assert.match(one.message, /ASTER_WALLET_PRIVATE_KEY is not in the Doppler config/);
  // Without a Doppler session, the answer and the refusal of manual entry name both keys.
  const bare = await connect({ env: world.env });
  t.after(() => bare.close());
  const locked = await balances(bare);
  assert.deepEqual(locked.missingSecrets, ['ASTER_WALLET_PRIVATE_KEY', SECRET]);
  assert.equal(locked.then.tool, 'fundkit_credentials');
  const manual = body(await bare.call('fundkit_credentials', { provider: 'manual', exchanges: ['aster'] }));
  assert.equal(manual.error, 'WALLET_KEY_NOT_ENTERED');
  assert.match(manual.message, /ASTER_WALLET_PRIVATE_KEY, ASTER_API_WALLET_PRIVATE_KEY/);
  assert.equal(world.aster.requests.length, 0);
});
