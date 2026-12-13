// Slice 2, criterion 2: the API passphrases of OKX, Bitget and KuCoin never leak. A full OKX top-up
// (Doppler passphrase, real pinned ccxt on a local transport, local chains) and the error paths of
// all three exchanges (manual cards, refused values, exchange errors that echo the passphrase) run;
// every tool result, MCP message, log line, process output and journal file is searched for each
// passphrase value. The hot-wallet key sweep of tests/leak.test.mjs is repeated here as well.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NETWORKS } from '../src/networks.mjs';
import { body, deliverSecret, FAKE_KEYS, privateDir, TEST_KEY } from './helpers.mjs';
import { ADDRESS, wiredVenue } from './wired.mjs';
import { APPROVE, world } from './world.mjs';

const PASSPHRASES = [FAKE_KEYS.OKX_PASSWORD, FAKE_KEYS.BITGET_PASSWORD, FAKE_KEYS.KUCOIN_PASSWORD];
const MANUAL_PASSPHRASE = 'manualKucoinPass-77';
const BARE_KEY = TEST_KEY.slice(2).toLowerCase();
const { arbitrum } = NETWORKS;
const CHAIN = 'USDT-Arbitrum One';
const ok = (data) => JSON.stringify({ code: '0', msg: '', data });

function captureProcessOutput(t) {
  const captured = [];
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream);
    stream.write = (chunk, ...rest) => {
      captured.push(String(chunk));
      return original(chunk, ...rest);
    };
    t.after(() => {
      stream.write = original;
    });
  }
  return captured;
}

function assertClean(texts, where) {
  for (const text of texts) {
    const value = String(text);
    for (const secret of [...PASSPHRASES, MANUAL_PASSPHRASE]) {
      assert.ok(!value.includes(secret), `${where} contains a passphrase: ${value.slice(0, 200)}`);
      assert.ok(!value.includes(encodeURIComponent(secret)), `${where} contains a passphrase (URL-encoded)`);
    }
    assert.ok(!value.toLowerCase().includes(BARE_KEY), `${where} contains the hot-wallet key`);
  }
}

test('the OKX, Bitget and KuCoin passphrases never appear in any tool result, MCP message, log line, output or journal', async (t) => {
  const output = captureProcessOutput(t);
  const deposits = [];
  const okxState = { echo: false };
  const okx = await wiredVenue(
    'okx',
    {
      'GET /api/v5/asset/currencies': ok([
        { ccy: 'USDT', chain: CHAIN, canDep: true, minDep: '0.1', ctAddr: arbitrum.usdt.toLowerCase() },
      ]),
      'GET /api/v5/asset/deposit-address': () =>
        okxState.echo
          ? {
              status: 400,
              text: JSON.stringify({
                code: '51000',
                msg: `Parameter passphrase ${FAKE_KEYS.OKX_PASSWORD} error`,
                data: [],
              }),
            }
          : ok([
              {
                chain: CHAIN,
                ctAddr: arbitrum.usdt.slice(-6),
                ccy: 'USDT',
                to: '6',
                addr: ADDRESS,
                selected: true,
              },
            ]),
      'GET /api/v5/asset/deposit-history': () => ok(deposits),
      // The automatic transfer after the credit (on by default): mode, funding balance, transfer, its state.
      'GET /api/v5/account/config': ok([{ acctLv: '2' }]),
      'GET /api/v5/asset/balances': ok([{ ccy: 'USDT', availBal: '100', bal: '100' }]),
      'POST /api/v5/asset/transfer': (request) =>
        ok([{ transId: '1000', ccy: 'USDT', clientId: request.body.clientId, amt: request.body.amt }]),
      'GET /api/v5/asset/transfer-state': (request) =>
        ok([
          {
            transId: '1000',
            clientId: request.query.clientId,
            ccy: 'USDT',
            amt: '2',
            type: '0',
            from: '6',
            to: '18',
            state: 'success',
          },
        ]),
    },
    { password: FAKE_KEYS.OKX_PASSWORD },
  );
  // Bitget and KuCoin answer every request with an error that quotes the passphrase.
  const echo = (passphrase) => () => ({
    status: 400,
    text: JSON.stringify({ code: '40099', msg: `bad passphrase ${passphrase}` }),
  });
  const bitget = await wiredVenue(
    'bitget',
    {
      'GET /api/v2/spot/wallet/deposit-records': echo(FAKE_KEYS.BITGET_PASSWORD),
      'GET /api/v2/spot/public/coins': echo(FAKE_KEYS.BITGET_PASSWORD),
      // Phase B: the account mode is read first (decision 9).
      'GET /api/v3/account/settings': echo(FAKE_KEYS.BITGET_PASSWORD),
    },
    { password: FAKE_KEYS.BITGET_PASSWORD },
  );
  const kucoin = await wiredVenue(
    'kucoin',
    {
      'GET /api/v1/deposits': echo(MANUAL_PASSPHRASE),
      'GET /api/ua/v2/account/mode': echo(MANUAL_PASSPHRASE),
    },
    { password: MANUAL_PASSPHRASE },
  );
  const w = await world(t, {
    elicit: APPROVE,
    exchangeClients: { okx: okx.client, bitget: bitget.client, kucoin: kucoin.client },
  });
  const results = [];
  const call = async (session, name, args) => {
    const result = await session.call(name, args);
    results.push(JSON.stringify(result));
    return body(result);
  };
  const session = await w.open();

  // OKX through Doppler (OKX_PASSWORD from the same config): plan, card, transfer, credited status.
  const planned = await call(session, 'topup_prepare', { exchange: 'okx', amount: '2' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  assert.equal(planned.plan.network.key, 'arbitrum');
  assert.equal(w.doppler.requests.at(-1).names.join(','), 'OKX_APIKEY,OKX_SECRET,OKX_PASSWORD');
  const sent = await call(session, 'topup_confirm', { planId: planned.plan.planId });
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  deposits.push({
    ccy: 'USDT',
    chain: CHAIN,
    amt: '2',
    state: '2',
    txId: sent.txHash,
    ts: String(Date.now()),
  });
  const credited = await call(session, 'topup_status', { planId: planned.plan.planId });
  assert.equal(credited.status, 'credited', JSON.stringify(credited));
  assert.equal(credited.then?.status, 'done', JSON.stringify(credited.then));
  // An OKX error that quotes the passphrase: the hold carries the exchange's words, redacted.
  okxState.echo = true;
  const echoed = await call(session, 'topup_prepare', { exchange: 'okx', amount: '2' });
  assert.equal(echoed.error, 'EXCHANGE_ERROR', JSON.stringify(echoed));
  assert.match(echoed.message, /\[redacted\]/);

  // Bitget through Doppler: the key probe fails with the passphrase in the exchange's answer.
  const bitgetHeld = await call(session, 'topup_prepare', { exchange: 'bitget', amount: '2' });
  assert.equal(bitgetHeld.error, 'EXCHANGE_ERROR', JSON.stringify(bitgetHeld));

  // KuCoin by manual cards: a passphrase of the wrong format is refused, then the real one.
  let reply = await call(session, 'fundkit_credentials', { provider: 'manual', exchanges: ['kucoin'] });
  for (const value of [
    FAKE_KEYS.KUCOIN_APIKEY,
    FAKE_KEYS.KUCOIN_SECRET,
    'my pass phrase',
    MANUAL_PASSPHRASE,
  ]) {
    const next = await call(session, 'fundkit_secret_submit', {
      stepId: reply.secretStep?.stepId ?? reply.retry.stepId,
      file: deliverSecret(privateDir(), value),
    });
    reply = next.error === 'VALUE_REFUSED' ? { secretStep: next.retry } : next;
  }
  assert.equal(reply.status, 'ready', JSON.stringify(reply));
  const kucoinHeld = await call(session, 'topup_prepare', { exchange: 'kucoin', amount: '2' });
  assert.equal(kucoinHeld.error, 'EXCHANGE_ERROR', JSON.stringify(kucoinHeld));
  // A Doppler passphrase for KuCoin is ignored while the manual one is held; an unknown exchange fails.
  await call(session, 'fundkit_credentials', { provider: 'manual', exchanges: ['okx', 'bitget', 'kucoin'] });
  await call(session, 'topup_status', { planId: 'tp-0' });

  assertClean(results, 'a tool result');
  assertClean(session.messages, 'an MCP message');
  assertClean(w.logs, 'a log line');
  assertClean(output, 'process output');
  const journal = path.join(w.stateDir);
  for (const name of fs.readdirSync(journal, { recursive: true })) {
    const file = path.join(journal, String(name));
    if (fs.statSync(file).isFile()) assertClean([fs.readFileSync(file, 'utf8')], `journal file ${name}`);
  }
  assert.ok(w.logs.length > 0 && results.length > 10);
});

// Phase C, step 7: the withdrawal tools on Bitget (a send and a records read that echo the passphrase) and KuCoin (a
// mode read that echoes it) never leak a passphrase.
test('Phase C: the Bitget and KuCoin passphrases never leak from the withdrawal tools', async (t) => {
  const output = captureProcessOutput(t);
  const bitgetOk = (data) => JSON.stringify({ code: '00000', msg: 'success', requestTime: 1, data });
  const bitgetEcho = (status) => ({
    status,
    text: JSON.stringify({ code: '40099', msg: `bad passphrase ${FAKE_KEYS.BITGET_PASSWORD}`, data: null }),
  });
  const routes = {
    'GET /api/v3/account/settings': {
      status: 400,
      text: JSON.stringify({ code: '25245', msg: 'classic', data: null }),
    },
    'GET /api/v2/spot/account/assets': bitgetOk([
      { coin: 'USDT', available: '50', frozen: '0', locked: '0' },
    ]),
    'GET /api/v2/spot/public/coins': bitgetOk([
      {
        coin: 'USDT',
        chains: [
          {
            chain: 'ArbitrumOne',
            withdrawable: 'true',
            withdrawFee: '0.1',
            extraWithdrawFee: '0',
            minWithdrawAmount: '1',
            contractAddress: arbitrum.usdt,
            withdrawMinScale: '6',
          },
        ],
      },
    ]),
    'POST /api/v2/spot/wallet/withdrawal': bitgetEcho(500),
    'GET /api/v2/spot/wallet/withdrawal-records': bitgetEcho(401),
  };
  const bitget = await wiredVenue('bitget', routes, { password: FAKE_KEYS.BITGET_PASSWORD });
  const kucoin = await wiredVenue(
    'kucoin',
    {
      'GET /api/ua/v2/account/mode': {
        status: 401,
        text: JSON.stringify({
          code: '400004',
          msg: `Invalid KC-API-PASSPHRASE ${FAKE_KEYS.KUCOIN_PASSWORD}`,
        }),
      },
    },
    { password: FAKE_KEYS.KUCOIN_PASSWORD },
  );
  for (const venue of [bitget, kucoin]) venue.client.enableRateLimit = false;
  const w = await world(t, {
    elicit: APPROVE,
    exchangeClients: { bitget: bitget.client, kucoin: kucoin.client },
  });
  const results = [];
  const session = await w.open();
  const call = async (name, args) => {
    const result = await session.call(name, args);
    results.push(JSON.stringify(result));
    return body(result);
  };
  const planned = await call('withdraw_prepare', { exchange: 'bitget', amount: '2' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  const unknown = await call('withdraw_confirm', { withdrawalId: planned.withdrawalId });
  assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
  const status = await call('withdraw_status', { withdrawalId: planned.withdrawalId });
  assert.equal(status.status, 'unknown', JSON.stringify(status));
  const held = await call('withdraw_prepare', { exchange: 'kucoin', amount: '2' });
  assert.equal(held.error, 'ACCOUNT_MODE_UNKNOWN', JSON.stringify(held));
  await session.close();

  assertClean(results, 'a tool result');
  assertClean(session.messages, 'an MCP message');
  assertClean(w.logs, 'a log line');
  assertClean(output, 'process output');
  for (const name of fs.readdirSync(w.stateDir, { recursive: true })) {
    const file = path.join(w.stateDir, String(name));
    if (fs.statSync(file).isFile()) assertClean([fs.readFileSync(file, 'utf8')], `journal file ${name}`);
  }
  assert.ok(fs.readdirSync(path.join(w.stateDir, 'withdrawals')).some((name) => name.endsWith('.json')));
});
