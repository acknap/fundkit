// Repair round 2, finding F2 (owner live check on e7a5e80): KuCoin futures sent maxWithdrawAmount as the JSON
// number 4.6E-9 and exchange_balances failed as a whole. Spec v3, decision 4: KuCoin maxWithdrawAmount and MEXC
// futures availableBalance and cashBalance are read exactly from their wire text in plain decimal or exponent
// syntax, by exact string arithmetic; a negative, a missing value or any other syntax holds. Spec v3, decision 1:
// exchange_balances returns what it could read and names an unreadable figure with its code; to_trading needs
// only the deposit-side figure, to_deposit and "max" toward the deposit account only the trading-side figure.

import assert from 'node:assert/strict';
import test from 'node:test';
import * as common from '../src/transfers/common.mjs';
import { kucoinRoutes } from './exchange-fakes.mjs';
import { transferRig } from './transfer-rig.mjs';
import { transferSession } from './transfer-session.mjs';
import { outcome, wiredVenue } from './wired.mjs';

const { exactWireDecimal } = common;
/** Through the namespace, so that the other tests still run where the reader is missing. */
const numberTextDecimal = (text) => common.numberTextDecimal(text);

const DUST = '{"code":"200000","data":{"currency":"USDT","accountEquity":0,"maxWithdrawAmount":4.6E-9}}';

test('F2 reader: exponent syntax is converted exactly; a sign or a broken exponent is no decimal', () => {
  assert.equal(numberTextDecimal('4.6E-9'), '0.0000000046');
  assert.equal(numberTextDecimal('4.6e-9'), '0.0000000046');
  assert.equal(numberTextDecimal('1E2'), '100');
  assert.equal(numberTextDecimal('1e2'), '100');
  assert.equal(numberTextDecimal('1.5E+3'), '1500');
  assert.equal(numberTextDecimal('12.34567891'), '12.34567891');
  assert.equal(numberTextDecimal('0.10000000000000000001'), '0.10000000000000000001');
  assert.equal(numberTextDecimal('-1e-9'), null);
  assert.equal(numberTextDecimal('-3'), null);
  assert.equal(numberTextDecimal('1e'), null);
  assert.equal(numberTextDecimal('e5'), null);
  assert.equal(numberTextDecimal(''), null);
  // An exponent beyond 1000 is refused rather than expanded (no exchange amount needs it).
  assert.equal(numberTextDecimal('1e1001'), null);
  assert.equal(numberTextDecimal('1e-1000'), `0.${'0'.repeat(999)}1`);
});

/** The KuCoin futures account-overview `data` object as a tracked client parses `data`. */
async function overview(data) {
  const { client } = await wiredVenue('kucoin', {
    'GET /api/v1/account-overview': `{"code":"200000","data":${data}}`,
  });
  return (await client.futuresPrivateGetAccountOverview({ currency: 'USDT' })).data;
}

test('F2 reader on the wire: 4.6E-9 reads as 0.0000000046; "4.6E-9" as a JSON string and -1e-9 hold', async () => {
  const field = 'KuCoin futures account-overview maxWithdrawAmount';
  assert.equal(
    exactWireDecimal(await overview('{"maxWithdrawAmount":4.6E-9}'), 'maxWithdrawAmount', field),
    '0.0000000046',
  );
  assert.equal(
    exactWireDecimal(await overview('{"maxWithdrawAmount":1.5E+3}'), 'maxWithdrawAmount', field),
    '1500',
  );
  for (const [text, options] of [
    ['{"maxWithdrawAmount":"4.6E-9"}', {}],
    ['{"maxWithdrawAmount":"4.6E-9"}', { numberOnly: true }],
    ['{"maxWithdrawAmount":-1e-9}', {}],
  ]) {
    const data = await overview(text);
    const { error } = await outcome(
      Promise.resolve().then(() => exactWireDecimal(data, 'maxWithdrawAmount', field, options)),
    );
    assert.equal(error?.code, 'TRANSFER_AVAILABLE_UNREADABLE', text);
  }
});

async function kucoinDust(overviewText = DUST) {
  const state = {};
  const rig = await transferRig('kucoin', {
    ...kucoinRoutes(state),
    'GET /api/v1/account-overview': overviewText,
  });
  return { rig, state };
}

const posts = (rig) => rig.requests.filter((request) => request.method === 'POST');

test('F2 KuCoin: exchange_balances with maxWithdrawAmount 4.6E-9 shows every figure', async (t) => {
  const { rig } = await kucoinDust();
  const { call } = await transferSession(t, { clients: { kucoin: rig.client } });
  const balances = await call('exchange_balances', { exchange: 'kucoin' });
  assert.equal(balances.mode, 'classic', JSON.stringify(balances));
  assert.deepEqual(balances.deposit, {
    account: 'MAIN',
    availableUSDT: '100',
    field: 'Funding account available',
  });
  assert.deepEqual(balances.trading, {
    account: 'CONTRACT',
    transferableUSDT: '0.0000000046',
    field: 'account-overview maxWithdrawAmount',
  });
  assert.equal(balances.transferNeeded, true);
});

test('F2 KuCoin dust: to_trading of 1 works; to_deposit of 1 exceeds; "max" to deposit holds; no POST for either', async () => {
  const { rig, state } = await kucoinDust();
  const up = await rig.transfer('to_trading', '1');
  assert.equal(up.status, 'done', JSON.stringify(up));
  assert.deepEqual(
    state.kucoinTransfers.map((row) => [row.fromAccountType, row.toAccountType, row.amount]),
    [['MAIN', 'CONTRACT', '1']],
  );
  const over = await rig.transfer('to_deposit', '1');
  assert.equal(over.error, 'TRANSFER_EXCEEDS_AVAILABLE', JSON.stringify(over));
  assert.match(over.message, /0\.0000000046/);
  assert.equal(over.nothingMoved, true);
  const max = await rig.transfer('to_deposit', 'max');
  assert.equal(max.error, 'TRANSFER_NOTHING_AVAILABLE', JSON.stringify(max));
  assert.equal(max.nothingMoved, true);
  assert.equal(posts(rig).length, 1, 'only the to_trading transfer was sent');
});

test('F2 partial balances: an unreadable trading-side figure is named; the mode, accounts and deposit figure are shown', async (t) => {
  const { rig } = await kucoinDust('{"code":"200000","data":{"currency":"USDT","maxWithdrawAmount":-1e-9}}');
  const { call } = await transferSession(t, { clients: { kucoin: rig.client } });
  const balances = await call('exchange_balances', { exchange: 'kucoin' });
  assert.equal(balances.mode, 'classic', JSON.stringify(balances));
  assert.equal(balances.deposit.availableUSDT, '100');
  assert.equal(balances.trading.account, 'CONTRACT');
  assert.equal(balances.trading.transferableUSDT, null);
  assert.equal(balances.trading.error, 'TRANSFER_AVAILABLE_UNREADABLE');
  assert.match(balances.trading.message, /maxWithdrawAmount/);
  assert.equal(balances.transferNeeded, true);
  assert.equal(balances.error, undefined);
  // to_trading needs only the deposit-side figure.
  const up = await rig.transfer('to_trading', '1');
  assert.equal(up.status, 'done', JSON.stringify(up));
});

const okxOk = (data) => ({ code: '0', msg: '', data });

function okxRoutes() {
  const transfers = [];
  return {
    'GET /api/v5/account/config': okxOk([{ uid: '1', acctLv: '2' }]),
    // A deposit-side figure fundkit cannot read: a JSON number where a decimal string is documented.
    'GET /api/v5/asset/balances':
      '{"code":"0","msg":"","data":[{"ccy":"USDT","availBal":12.5,"bal":"12.5"}]}',
    'GET /api/v5/account/max-withdrawal': okxOk([{ ccy: 'USDT', maxWd: '3.5', maxWdEx: '3.5' }]),
    'POST /api/v5/asset/transfer': (request) => {
      transfers.push({ ...request.body, transId: String(70 + transfers.length), state: 'success' });
      return okxOk([{ transId: transfers.at(-1).transId, clientId: request.body.clientId, ccy: 'USDT' }]);
    },
    'GET /api/v5/asset/transfer-state': (request) =>
      okxOk(
        transfers
          .filter((row) => row.clientId === request.query.clientId)
          .map((row) => ({ ...row, ccy: 'USDT', type: '0' })),
      ),
  };
}

test('F2 one-sided limits: OKX with an unreadable deposit-side figure still moves to_deposit; balances names that figure', async (t) => {
  const rig = await transferRig('okx', okxRoutes());
  const down = await rig.transfer('to_deposit', '1');
  assert.equal(down.status, 'done', JSON.stringify(down));
  const max = await rig.transfer('to_deposit', 'max');
  assert.equal(max.amount, '3.5', JSON.stringify(max));
  assert.equal((await rig.transfer('to_trading', '1')).error, 'TRANSFER_AVAILABLE_UNREADABLE');
  const { call } = await transferSession(t, { clients: { okx: rig.client } });
  const balances = await call('exchange_balances', { exchange: 'okx' });
  assert.equal(balances.trading.transferableUSDT, '3.5', JSON.stringify(balances));
  assert.equal(balances.deposit.availableUSDT, null);
  assert.equal(balances.deposit.error, 'TRANSFER_AVAILABLE_UNREADABLE');
});

test('F2 MEXC: availableBalance and cashBalance in exponent syntax are read exactly', async () => {
  const text =
    '{"success":true,"code":0,"data":{"currency":"USDT","availableBalance":1.25E1,"cashBalance":1e1}}';
  const rig = await transferRig('mexc', {
    'GET /api/v1/private/account/asset/USDT': text,
    'GET /api/v3/account': { balances: [{ asset: 'USDT', free: '5', locked: '0' }] },
  });
  const figure = await rig.adapter.tradingTransferable(await rig.adapter.detect());
  assert.equal(figure.amount, '10');
  const over = await rig.transfer('to_deposit', '10.5');
  assert.equal(over.error, 'TRANSFER_EXCEEDS_AVAILABLE', JSON.stringify(over));
});
