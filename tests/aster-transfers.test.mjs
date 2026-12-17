// Spec "Hyperliquid and Aster in fundkit" v2, decisions 5 (d), 20 and 21, criterion 9: Aster balances and the internal
// transfer on the pinned ccxt client with a local transport, each request signed by the real signer process.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recoverTypedDataAddress } from 'viem';
import { REQUEST_DOMAIN, REQUEST_TYPES, SIGNED_REQUESTS } from '../src/aster.mjs';
import { Journal } from '../src/journal.mjs';
import { startSigner } from '../src/signer/client.mjs';
import { createTransferTools } from '../src/tools/transfer.mjs';
import { createTransferAdapter } from '../src/transfers/index.mjs';
import {
  ASTER_API_TEST_ADDRESS,
  ASTER_TEST_ADDRESS,
  startFakeDoppler,
  TEST_KEY,
  testToken,
  WALLET_TEST_SECRETS,
} from './helpers.mjs';
import { lostAnswer, wiredWallet } from './wired-wallet.mjs';

/** The signed string and the signature of an Aster request (query of a GET, body of a POST). */
function signedParts(request) {
  const text = request.method === 'GET' ? request.rawQuery : request.rawBody;
  const at = text.lastIndexOf('&signature=');
  return {
    message: text.slice(0, at),
    signature: text.slice(at + '&signature='.length),
    params: Object.fromEntries(new URLSearchParams(text.slice(0, at))),
  };
}

async function rig(t, routes, secrets = WALLET_TEST_SECRETS) {
  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: { HOT_WALLET_PRIVATE_KEY: TEST_KEY, ...secrets },
  });
  t.after(() => doppler.close());
  const signer = await startSigner(token, { env: { FUNDKIT_DOPPLER_API: doppler.url } });
  t.after(() => signer.close());
  const { client, requests } = await wiredWallet('aster', routes);
  const journal = new Journal(fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-aster-')));
  const wallet = {
    address: ASTER_TEST_ADDRESS,
    apiWallet: signer.wallets.asterApi?.address ?? null,
    signer: async () => signer,
  };
  const tools = createTransferTools({
    credentials: {
      keysFor: async () => ({ wallet: ASTER_TEST_ADDRESS, apiWallet: wallet.apiWallet, source: 'signer' }),
      values: () => [],
      refusal: () => null,
    },
    journal,
    adapterFor: async (exchange) => createTransferAdapter(exchange, client, wallet),
    log: () => {},
  });
  return { tools, requests, journal, signer };
}

const BALANCES = {
  'GET /api/v3/account': {
    feeTier: 0,
    canTrade: true,
    balances: [
      { asset: 'ASTER', free: '3', locked: '0' },
      { asset: 'USDT', free: '12.5', locked: '1' },
    ],
  },
  'GET /fapi/v3/balance': [
    {
      accountAlias: 'x',
      asset: 'USDT',
      balance: '30.0',
      crossWalletBalance: '30.0',
      availableBalance: '26',
      maxWithdrawAmount: '25.25',
    },
    { accountAlias: 'x', asset: 'USDC', balance: '1', maxWithdrawAmount: '1' },
  ],
};

async function assertSignedByListed(requests, signerAddress) {
  for (const request of requests) {
    const key = `${request.method} ${request.path}`;
    assert.ok(Object.hasOwn(SIGNED_REQUESTS, key), `${key} is a listed request`);
    assert.equal(`https://${request.host}`, SIGNED_REQUESTS[key].base);
    const { message, signature, params } = signedParts(request);
    assert.equal(params.user, ASTER_TEST_ADDRESS);
    assert.equal(params.signer, signerAddress);
    const recovered = await recoverTypedDataAddress({
      domain: REQUEST_DOMAIN,
      types: REQUEST_TYPES,
      primaryType: 'Message',
      message: { msg: message },
      signature,
    });
    assert.equal(recovered, signerAddress, `${key} is signed by the signer's request key`);
  }
}

test('decision 20: the spot account is the deposit account (USDT free), the perpetual account the trading account (maxWithdrawAmount)', async (t) => {
  const { tools, requests } = await rig(t, BALANCES);
  const answer = await tools.balances({ exchange: 'aster' });
  assert.equal(answer.exchange, 'aster');
  assert.deepEqual(answer.deposit, { account: 'spot', availableUSDT: '12.5', field: 'spot USDT free' });
  assert.deepEqual(answer.trading, {
    account: 'perp',
    transferableUSDT: '25.25',
    field: 'perpetual USDT maxWithdrawAmount',
  });
  assert.equal(answer.transferNeeded, true);
  assert.equal(requests.length, 2);
  await assertSignedByListed(requests, ASTER_API_TEST_ADDRESS);
});

test('decision 21: a transfer with status SUCCESS is done; its request carries the transfer id as clientTranId', async (t) => {
  const { tools, requests } = await rig(t, {
    ...BALANCES,
    'POST /fapi/v3/asset/wallet/transfer': { tranId: 21841, status: 'SUCCESS' },
  });
  const answer = await tools.transfer({ exchange: 'aster', direction: 'to_trading', amount: '10' });
  assert.equal(answer.status, 'done', JSON.stringify(answer));
  assert.equal(answer.exchangeId, '21841');
  assert.equal(answer.from, 'spot');
  assert.equal(answer.to, 'perp');
  const posts = requests.filter((request) => request.method === 'POST');
  assert.equal(posts.length, 1);
  const { params } = signedParts(posts[0]);
  assert.deepEqual(
    {
      amount: params.amount,
      asset: params.asset,
      clientTranId: params.clientTranId,
      kindType: params.kindType,
    },
    { amount: '10', asset: 'USDT', clientTranId: answer.transferId.slice(3), kindType: 'SPOT_FUTURE' },
  );
  await assertSignedByListed(requests, ASTER_API_TEST_ADDRESS);
  const back = await tools.transfer({ exchange: 'aster', direction: 'to_deposit', amount: 'max' });
  assert.equal(back.status, 'done');
  assert.equal(
    signedParts(requests.filter((request) => request.method === 'POST')[1]).params.kindType,
    'FUTURE_SPOT',
  );
  assert.equal(back.amount, '25.25');
  // The amount never exceeds the figure read just before the call.
  const over = await tools.transfer({ exchange: 'aster', direction: 'to_trading', amount: '12.6' });
  assert.equal(over.error, 'TRANSFER_EXCEEDS_AVAILABLE');
});

test('decision 21: a lost answer stays unknown and is never sent again; a documented code is refused', async (t) => {
  const lost = await rig(t, { ...BALANCES, 'POST /fapi/v3/asset/wallet/transfer': lostAnswer });
  const answer = await lost.tools.transfer({ exchange: 'aster', direction: 'to_trading', amount: '5' });
  assert.equal(answer.status, 'unknown', JSON.stringify(answer));
  assert.notEqual(answer.nothingMoved, true);
  for (let i = 0; i < 2; i += 1) {
    const status = await lost.tools.status({ transferId: answer.transferId });
    assert.equal(status.status, 'unknown');
    assert.match(status.message, /Aster documents no lookup of a transfer/);
  }
  assert.equal(lost.requests.filter((request) => request.method === 'POST').length, 1);

  const refused = await rig(t, {
    ...BALANCES,
    'POST /fapi/v3/asset/wallet/transfer': {
      status: 400,
      text: JSON.stringify({ code: -2018, msg: 'Balance is insufficient' }),
    },
  });
  const no = await refused.tools.transfer({ exchange: 'aster', direction: 'to_trading', amount: '5' });
  assert.equal(no.status, 'refused', JSON.stringify(no));
  assert.equal(no.nothingMoved, true);
  assert.equal(no.exchangeCode, '-2018');
  const odd = await rig(t, {
    ...BALANCES,
    'POST /fapi/v3/asset/wallet/transfer': {
      status: 400,
      text: JSON.stringify({ code: -1000, msg: 'An unknown error occured' }),
    },
  });
  assert.equal(
    (await odd.tools.transfer({ exchange: 'aster', direction: 'to_trading', amount: '5' })).status,
    'unknown',
  );
  const pending = await rig(t, {
    ...BALANCES,
    'POST /fapi/v3/asset/wallet/transfer': { tranId: 1, status: 'PROCESSING' },
  });
  assert.equal(
    (await pending.tools.transfer({ exchange: 'aster', direction: 'to_trading', amount: '5' })).status,
    'unknown',
  );
});

test('decision 20: an account before its first deposit (-5050) is an unreadable balance with a message that says so', async (t) => {
  const before = {
    status: 400,
    text: JSON.stringify({ code: -5050, msg: 'This function can only be used after deposit' }),
  };
  const { tools, requests } = await rig(t, { 'GET /api/v3/account': before, 'GET /fapi/v3/balance': before });
  const answer = await tools.balances({ exchange: 'aster' });
  for (const [side, field] of [
    [answer.deposit, 'availableUSDT'],
    [answer.trading, 'transferableUSDT'],
  ]) {
    assert.equal(side.error, 'BALANCE_UNREADABLE', JSON.stringify(answer));
    assert.equal(side[field], null);
    assert.match(side.message, /before its first deposit/);
    assert.match(side.message, /-5050/);
    assert.match(side.message, /This function can only be used after deposit/);
  }
  assert.match(answer.unreadable, /before its first deposit/);
  assert.equal(requests.length, 2);
  await assertSignedByListed(requests, ASTER_API_TEST_ADDRESS);
  // Nothing is moved out of a balance that cannot be read.
  for (const direction of ['to_trading', 'to_deposit']) {
    const held = await tools.transfer({ exchange: 'aster', direction, amount: '1' });
    assert.equal(held.error, 'BALANCE_UNREADABLE', JSON.stringify(held));
    assert.equal(held.nothingMoved, true);
  }
  assert.equal(requests.filter((request) => request.method === 'POST').length, 0);
  // One account with a balance: only the other figure is unreadable.
  const half = await rig(t, { ...BALANCES, 'GET /api/v3/account': before });
  const mixed = await half.tools.balances({ exchange: 'aster' });
  assert.equal(mixed.deposit.error, 'BALANCE_UNREADABLE');
  assert.equal(mixed.trading.transferableUSDT, '25.25');
});
