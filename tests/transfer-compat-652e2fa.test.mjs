// Repair round 3: transfer records journaled by 652e2fa stay usable. tests/fixtures/transfers-652e2fa holds records
// written by the 652e2fa code itself (its executeTransfer and transferStatus on its own test rig), with the owner's
// transfer ids and the answers of the owner's live check: Gate tx_id 2002190247064 and 2002171112169 left unknown
// by ORDER_NOT_EXISTS (H1); Binance tranId 441967402081 and 442005469111 left unknown, "its transfer history does
// not list it yet" (H2); Binance -1002 left unknown "no documented answer from Binance (PermissionDenied)" (H3,
// nothing moved). exchange_transfer_status resolves them with the current code once the evidence is listed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { answer, transferRig } from './transfer-rig.mjs';

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'transfers-652e2fa');
const GATE_IN = 'tr-2865348501f49c437a1535e7c7317514';
const GATE_OUT = 'tr-2cc7ce041193891a04c07ea9b71a3c65';
const BINANCE_IN = 'tr-5f93a1b5a4c1613a6f98dea334028808';
const BINANCE_OUT = 'tr-c8f2a5234050006ae8cbf13cecb71106';
const BINANCE_REFUSED = 'tr-db21de7421236defafbae58b13c36fc8';

/** A state directory holding a copy of the 652e2fa records. */
function stateWith652Records() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-compat-652e2fa-'));
  fs.mkdirSync(path.join(dir, 'transfers'));
  for (const name of fs.readdirSync(FIXTURES)) {
    fs.copyFileSync(path.join(FIXTURES, name), path.join(dir, 'transfers', name));
  }
  return dir;
}

const fixture = (id) => JSON.parse(fs.readFileSync(path.join(FIXTURES, `${id}.json`), 'utf8'));
const journaledMs = (id) => Date.parse(fixture(id).createdAt);

test('the fixtures are 652e2fa records: open (unknown) with the live answers of the owner check', () => {
  const expected = {
    [GATE_IN]: ['gate', '2002190247064', /ORDER_NOT_EXISTS/],
    [GATE_OUT]: ['gate', '2002171112169', /ORDER_NOT_EXISTS/],
    [BINANCE_IN]: ['binance', '441967402081', /does not list it yet/],
    [BINANCE_OUT]: ['binance', '442005469111', /does not list it yet/],
    [BINANCE_REFUSED]: ['binance', undefined, /no documented answer from Binance \(PermissionDenied\)/],
  };
  for (const [id, [exchange, exchangeId, text]] of Object.entries(expected)) {
    const record = fixture(id);
    assert.equal(record.version, 1);
    assert.equal(record.exchange, exchange);
    assert.equal(record.state, 'unknown');
    assert.equal(record.outcome.exchangeId, exchangeId);
    assert.match(record.outcome.exchangeText, text);
  }
});

function gateRoutes(lookup) {
  const row = (id, change, ms) => ({
    time: ms / 1000,
    change,
    balance: '1',
    type: 'dnw',
    text: '',
    contract: '',
    trade_id: '',
    id,
  });
  return {
    'GET /api/v4/wallet/order_status': answer(400, {
      label: 'ORDER_NOT_EXISTS',
      message: 'Order not exists',
    }),
    'GET /api/v4/wallet/transfers': lookup,
    'GET /api/v4/futures/usdt/account_book': [
      row('41820001', '1', journaledMs(GATE_IN) + 312.5),
      row('41820002', '-1', journaledMs(GATE_OUT) + 287.25),
    ],
  };
}

test('Gate: the 652e2fa records resolve done on the futures account book when the lookup by tx_id gives no answer', async () => {
  const lookup = answer(400, { label: 'ORDER_NOT_EXISTS', message: 'Order not exists' });
  const rig = await transferRig('gate', gateRoutes(lookup), { stateDir: stateWith652Records() });
  for (const [id, txId, row] of [
    [GATE_IN, '2002190247064', '41820001'],
    [GATE_OUT, '2002171112169', '41820002'],
  ]) {
    const status = await rig.status(id);
    assert.equal(status.status, 'done', JSON.stringify(status));
    assert.equal(status.exchangeId, txId);
    assert.equal(rig.journal.readTransfer(id).record.outcome.historyId, row);
  }
  assert.equal(rig.sent('POST', '/api/v4/wallet/transfers').length, 0);
});

test('Gate: the 652e2fa records resolve done by tx_id when Gate lists them (GET /wallet/transfers success)', async () => {
  const accounts = { 2002190247064: ['spot', 'futures'], 2002171112169: ['futures', 'spot'] };
  const lookup = (request) => ({
    tx_id: request.query.tx_id,
    status: 'success',
    currency: 'USDT',
    amount: '1',
    from_account: accounts[request.query.tx_id][0],
    to_account: accounts[request.query.tx_id][1],
    settle: 'usdt',
    currency_pair: null,
  });
  const rig = await transferRig('gate', gateRoutes(lookup), { stateDir: stateWith652Records() });
  for (const [id, txId] of [
    [GATE_IN, '2002190247064'],
    [GATE_OUT, '2002171112169'],
  ]) {
    const status = await rig.status(id);
    assert.equal(status.status, 'done', JSON.stringify(status));
    assert.equal(status.exchangeId, txId);
    assert.equal(status.exchangeCode, 'success');
  }
  assert.deepEqual(
    rig.sent('GET', '/api/v4/wallet/transfers').map((query) => query.tx_id),
    ['2002190247064', '2002171112169'],
  );
});

test('Binance: the 652e2fa records resolve done by tranId; the -1002 one stays unknown and takes no row', async () => {
  const second = (id) => Math.floor(journaledMs(id) / 1000) * 1000;
  const history = [
    ['MAIN_UMFUTURE', '441967402081', second(BINANCE_IN)],
    ['UMFUTURE_MAIN', '442005469111', second(BINANCE_OUT)],
  ];
  const rig = await transferRig(
    'binance',
    {
      'GET /sapi/v1/asset/transfer': (request) => {
        const start = Number(request.query.startTime);
        const end = Number(request.query.endTime);
        const rows = history
          .filter(([type, , ms]) => type === request.query.type && ms >= start && ms <= end)
          .map(
            ([type, tranId, ms]) =>
              `{"asset":"USDT","amount":"1","type":"${type}","status":"CONFIRMED","tranId":${tranId},"timestamp":${ms}}`,
          );
        return rows.length === 0 ? '{"total":0}' : `{"total":${rows.length},"rows":[${rows.join(',')}]}`;
      },
    },
    { stateDir: stateWith652Records() },
  );
  for (const [id, tranId] of [
    [BINANCE_IN, '441967402081'],
    [BINANCE_OUT, '442005469111'],
  ]) {
    const status = await rig.status(id);
    assert.equal(status.status, 'done', JSON.stringify(status));
    assert.equal(status.exchangeId, tranId);
    assert.equal(status.exchangeCode, 'CONFIRMED');
  }
  const refused = await rig.status(BINANCE_REFUSED);
  assert.equal(refused.status, 'unknown', JSON.stringify(refused));
  assert.doesNotMatch(refused.message, /[Nn]othing (was )?moved/);
  assert.equal(refused.exchangeId, undefined);
  assert.equal(rig.sent('POST', '/sapi/v1/asset/transfer').length, 0);
});
