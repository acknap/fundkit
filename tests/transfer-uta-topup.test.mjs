// Phase B, step 7 (decision 9): top-ups in Bitget UTA and KuCoin UTA read the unified-account deposit address
// and deposit history (Bitget v3, KuCoin /api/ua/v2) and end credited; the automatic transfer works there; a
// KuCoin UTA address that credits the unified account needs no transfer. Classic accounts keep their endpoints.

import assert from 'node:assert/strict';
import test from 'node:test';
import { NETWORKS } from '../src/networks.mjs';
import { kucoinDeposit, kucoinRoutes } from './exchange-fakes.mjs';
import { body, FAKE_KEYS } from './helpers.mjs';
import { ADDRESS, wiredVenue } from './wired.mjs';
import { world } from './world.mjs';

const { bsc, arbitrum } = NETWORKS;
const bitgetOk = (data) => ({ code: '00000', msg: 'success', requestTime: Date.now(), data });

function bitgetChain(network) {
  return {
    chain: network.ids.bitget,
    needTag: 'false',
    rechargeable: 'true',
    minDepositAmount: '0.01',
    contractAddress: network.usdt.toLowerCase(),
  };
}

function bitgetRoutes(state) {
  state.records ??= [];
  state.transfers ??= [];
  return {
    'GET /api/v2/spot/public/coins': bitgetOk([
      { coin: 'USDT', chains: [bitgetChain(bsc), bitgetChain(arbitrum)] },
    ]),
    'GET /api/v3/account/settings': () =>
      state.classic
        ? {
            status: 400,
            text: JSON.stringify({ code: '25245', msg: 'The account is not the unified account mode' }),
          }
        : bitgetOk({ uid: '1', accountMode: 'unified' }),
    'GET /api/v3/account/deposit-address': (request) =>
      bitgetOk({ address: ADDRESS, chain: request.query.chain, coin: 'USDT', tag: null, url: '' }),
    'GET /api/v3/account/deposit-records': () => bitgetOk(state.records),
    'GET /api/v2/spot/wallet/deposit-address': (request) =>
      bitgetOk({ address: ADDRESS, chain: request.query.chain, coin: 'USDT', tag: '', url: '' }),
    'GET /api/v2/spot/wallet/deposit-records': () => bitgetOk(state.classicRecords ?? []),
    'GET /api/v3/account/funding-assets': bitgetOk([
      { coin: 'USDT', balance: '50', available: '50', frozen: '0' },
    ]),
    'POST /api/v3/account/transfer': (request) => {
      state.transfers.push({
        ...request.body,
        transferId: `t${state.transfers.length}`,
        status: 'Successful',
        coin: 'USDT',
      });
      return bitgetOk({ transferId: `t${state.transfers.length}`, clientOid: request.body.clientOid });
    },
    'GET /api/v3/account/sub-transfer-record': (request) =>
      bitgetOk({
        list: state.transfers.filter((row) => row.clientOid === request.query.clientOid),
        cursor: '',
      }),
  };
}

const paths = (requests) => [...new Set(requests.map((request) => `${request.method} ${request.path}`))];

test('Bitget UTA and KuCoin UTA top-ups use the unified endpoints and end credited; then the automatic transfer', async (t) => {
  const bitgetState = {};
  const bitget = await wiredVenue('bitget', bitgetRoutes(bitgetState), {
    password: FAKE_KEYS.BITGET_PASSWORD,
  });
  bitget.client.enableRateLimit = false;
  const kucoinState = { kucoinMode: 'UNIFIED', kucoinTo: 'FUNDING' };
  const kucoin = await wiredVenue('kucoin', kucoinRoutes(kucoinState), {
    password: FAKE_KEYS.KUCOIN_PASSWORD,
  });
  kucoin.client.enableRateLimit = false;
  const w = await world(t, {
    balance: '20',
    exchangeClients: { bitget: bitget.client, kucoin: kucoin.client },
  });
  const session = await w.open();
  const call = async (name, args) => body(await session.call(name, args));

  // Bitget UTA.
  const planned = await call('topup_prepare', { exchange: 'bitget', amount: '2', thenToTrading: true });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  assert.match(planned.plan.depositAddress.source, /\/api\/v3\/account\/deposit-address/);
  assert.equal(planned.plan.thenToTrading.account, 'uta');
  const sent = await call('topup_confirm', { planId: planned.plan.planId });
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  bitgetState.records.push({
    orderId: '9',
    recordId: sent.txHash,
    coin: 'USDT',
    type: 'deposit',
    dest: 'on_chain',
    size: '2',
    status: 'success',
    chain: 'BEP20',
    createdTime: String(Date.now()),
    updatedTime: String(Date.now()),
  });
  const credited = await call('topup_status', { planId: planned.plan.planId });
  assert.equal(credited.status, 'credited', JSON.stringify(credited));
  assert.equal(credited.amount, '2');
  assert.equal(credited.then.status, 'done', JSON.stringify(credited.then));
  assert.deepEqual(
    bitgetState.transfers.map((row) => [row.fromType, row.toType, row.amount, row.allowBorrow]),
    [['spot', 'uta', '2', 'no']],
  );
  assert.ok(
    !paths(bitget.requests).some((entry) => entry.includes('/api/v2/spot/wallet/')),
    paths(bitget.requests).join(', '),
  );

  // KuCoin UTA: the deposit address and history come from /api/ua/v2.
  const kc = await call('topup_prepare', { exchange: 'kucoin', amount: '1', thenToTrading: true });
  assert.equal(kc.status, 'planned', JSON.stringify(kc));
  assert.match(kc.plan.depositAddress.source, /\/api\/ua\/v2\/asset\/deposit\/address/);
  assert.equal(kc.plan.thenToTrading.account, 'UNIFIED');
  const kcSent = await call('topup_confirm', { planId: kc.plan.planId });
  kucoinState.kucoinDeposits.push(kucoinDeposit(kcSent.txHash));
  const kcCredited = await call('topup_status', { planId: kc.plan.planId });
  assert.equal(kcCredited.status, 'credited', JSON.stringify(kcCredited));
  assert.equal(kcCredited.then.status, 'done', JSON.stringify(kcCredited.then));
  assert.deepEqual(
    kucoinState.kucoinTransfers.map((row) => [row.fromAccountType, row.toAccountType, row.amount]),
    [['FUNDING', 'UNIFIED', '1']],
  );
  const kcPaths = paths(kucoin.requests);
  assert.ok(kcPaths.includes('GET /api/ua/v2/asset/deposit/address'));
  assert.ok(kcPaths.includes('GET /api/ua/v2/asset/deposit/history'));
  assert.ok(
    !kcPaths.includes('GET /api/v3/deposit-addresses') && !kcPaths.includes('GET /api/v1/deposits'),
    kcPaths.join(', '),
  );

  // A KuCoin UTA address that credits the unified account: no transfer.
  kucoinState.kucoinTo = 'UNIFIED';
  const direct = await call('topup_prepare', { exchange: 'kucoin', amount: '1', thenToTrading: true });
  assert.equal(direct.plan.thenToTrading.depositCreditsTrading, true);
  const directSent = await call('topup_confirm', { planId: direct.plan.planId });
  kucoinState.kucoinDeposits.push(kucoinDeposit(directSent.txHash, { id: 'd2' }));
  const directStatus = await call('topup_status', { planId: direct.plan.planId });
  assert.equal(directStatus.then.status, 'notNeeded', JSON.stringify(directStatus.then));
  assert.equal(kucoinState.kucoinTransfers.length, 1);

  // Classic Bitget (25245) keeps the v2 wallet endpoints.
  bitgetState.classic = true;
  const classic = await call('topup_prepare', { exchange: 'bitget', amount: '1' });
  assert.equal(classic.status, 'planned', JSON.stringify(classic));
  assert.match(classic.plan.depositAddress.source, /\/api\/v2\/spot\/wallet\/deposit-address/);
});

test('an unknown account mode holds the top-up (ACCOUNT_MODE_UNKNOWN), nothing is planned', async (t) => {
  const state = { kucoinMode: 'HYBRID' };
  const kucoin = await wiredVenue('kucoin', kucoinRoutes(state), { password: FAKE_KEYS.KUCOIN_PASSWORD });
  kucoin.client.enableRateLimit = false;
  const w = await world(t, { exchangeClients: { kucoin: kucoin.client } });
  const session = await w.open();
  const held = body(await session.call('topup_prepare', { exchange: 'kucoin', amount: '1' }));
  assert.equal(held.error, 'ACCOUNT_MODE_UNKNOWN', JSON.stringify(held));
  assert.equal(held.nothingSent, true);
});
