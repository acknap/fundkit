// Phase C, step 4d: Gate withdrawals from the spot account (classic) or the unified account (unified modes) with
// a withdraw_order_id, on a real pinned ccxt client with a local transport. Gate documents no fee mode for
// POST /withdrawals: the amount is sent unchanged and the fee mode is unverified.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { NETWORKS } from '../src/networks.mjs';
import { redact } from '../src/log.mjs';
import { confirmWithdrawal } from '../src/withdrawals/run.mjs';
import { answer, freshState, HOT_WALLET, withdrawContract } from './withdraw-contract.mjs';
import { prepareAndSend, withdrawRig } from './withdraw-rig.mjs';

const fail = (label) => answer(400, { label, message: 'refused' });

let ids = 0;
function routesFor(mode) {
  return (state) => ({
    'GET /api/v4/unified/unified_mode': { mode, settings: {} },
    'GET /api/v4/spot/accounts': [{ currency: 'USDT', available: state.free, locked: '0' }],
    'GET /api/v4/wallet/currency_chains': ['bsc', 'arbitrum']
      .filter((key) => state[key] !== null)
      .map((key) => ({
        chain: NETWORKS[key].ids.gate,
        name_en: NETWORKS[key].label,
        contract_address: NETWORKS[key].usdt,
        is_disabled: 0,
        is_deposit_disabled: 0,
        is_withdraw_disabled: state[key].enabled === false ? 1 : 0,
        decimal: key === 'bsc' ? '8' : '6',
        withdraw_amount_min: '1',
      })),
    'GET /api/v4/wallet/withdraw_status': [
      {
        currency: 'USDT',
        name: 'Tether',
        withdraw_fix: '1',
        withdraw_percent: '0%',
        withdraw_amount_mini: '1',
        withdraw_fix_on_chains: {
          ETH: '3',
          ...(state.bsc === null ? {} : { BSC: state.bsc.fee ?? '0.8' }),
          ...(state.arbitrum === null ? {} : { ARBEVM: state.arbitrum.fee ?? '0.8' }),
        },
        withdraw_percent_on_chains: {
          ETH: '0%',
          ...(state.bsc === null ? {} : { BSC: state.bsc.percent ?? '0%' }),
          ...(state.arbitrum === null ? {} : { ARBEVM: state.arbitrum.percent ?? '0%' }),
        },
      },
    ],
    'POST /api/v4/withdrawals': (request) => {
      if (state.send) return state.send(request);
      ids += 1;
      const entry = row(request.body, `w${ids}`);
      state.history.push(entry);
      return entry;
    },
    'GET /api/v4/wallet/withdrawals': (request) =>
      state.history.filter(
        (entry) =>
          (!request.query.withdraw_id || entry.id === request.query.withdraw_id) &&
          (!request.query.withdraw_order_id || entry.withdraw_order_id === request.query.withdraw_order_id),
      ),
  });
}

function row(body, id) {
  return {
    id,
    txid: '',
    block_number: '0',
    withdraw_order_id: body.withdraw_order_id,
    timestamp: String(Math.floor(Date.now() / 1000)),
    amount: body.amount,
    fee: '0.8',
    currency: 'USDT',
    address: body.address,
    fail_reason: '',
    status: 'REQUEST',
    chain: body.chain,
  };
}

withdrawContract({
  exchange: 'gate',
  label: 'Gate',
  feeMode: 'unverified',
  fee: '0.8',
  percentFee: true,
  modes: [
    { name: 'classic', mode: 'classic', source: 'spot', routes: routesFor('classic') },
    {
      name: 'unified (multi_currency)',
      mode: 'multi_currency',
      source: 'unified',
      routes: routesFor('multi_currency'),
    },
  ],
  sendRoute: 'POST /api/v4/withdrawals',
  expectRequest(sent, plan, record) {
    assert.deepEqual(
      {
        currency: sent.currency,
        amount: sent.amount,
        chain: sent.chain,
        address: sent.address,
        withdraw_order_id: sent.withdraw_order_id,
      },
      {
        currency: 'USDT',
        amount: '12.5',
        chain: 'BSC',
        address: HOT_WALLET,
        withdraw_order_id: record.clientId,
      },
    );
    assert.match(sent.withdraw_order_id, /^[0-9a-f]{32}$/);
  },
  refusal: (label) => () => fail(label),
  refusals: [
    ['BALANCE_NOT_ENOUGH', 'WITHDRAW_EXCEEDS_AVAILABLE'],
    ['ADDRESS_NOT_USED', 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    ['API_WITHDRAW_DISABLED', 'WITHDRAW_DISABLED'],
    ['WITHDRAWAL_OVER_LIMIT', 'WITHDRAW_LIMIT_EXCEEDED'],
    ['READ_ONLY', 'WITHDRAW_PERMISSION_MISSING', 'withdrawal read-write'],
    ['FORBIDDEN', 'WITHDRAW_PERMISSION_MISSING', 'withdrawal read-write'],
    ['IP_FORBIDDEN', 'WITHDRAW_PERMISSION_MISSING', "this server's IP on the key's IP whitelist"],
  ],
  undocumented: 'SOMETHING_NEW',
  statuses: {
    pending: ['REQUEST', 'MANUAL', 'EXTPEND', 'FAIL', 'VERIFY', 'PROCES', 'PEND', 'DMOVE', 'REVIEW'],
    failed: ['CANCEL'],
    success: ['DONE'],
    unknown: 'INVALID',
  },
  setStatus(entry, status, { tx, reason }) {
    entry.status = status;
    if (tx !== undefined) {
      entry.txid = tx;
      entry.block_number = '123';
    }
    if (reason !== undefined) entry.fail_reason = reason;
  },
  lostRow: (state, planned) =>
    row(
      {
        withdraw_order_id: planned.withdrawalId.slice(3),
        amount: planned.plan.amount,
        address: HOT_WALLET,
        chain: planned.plan.network.exchangeChain,
      },
      'w900',
    ),
});

test('Gate: DONE with block_number 0 is not final yet (pending); the failure reason is quoted', async () => {
  const state = freshState();
  const rig = await withdrawRig('gate', routesFor('classic')(state));
  const { planned } = await prepareAndSend(rig);
  state.history[0].status = 'DONE';
  state.history[0].txid = `0x${'cd'.repeat(32)}`;
  const early = await rig.status(planned.withdrawalId);
  assert.equal(early.status, 'pending', JSON.stringify(early));
  state.history[0].status = 'CANCEL';
  state.history[0].fail_reason = 'address risk';
  const failed = await rig.status(planned.withdrawalId);
  assert.equal(failed.status, 'failed');
  assert.match(failed.message, /address risk/);
});

// Follow-up spec v1, decision 2: Gate's parameter labels with HTTP 400 are a refusal that quotes Gate's message,
// redacted as every exchange text is. The owner's live check (2026-12-12) saw INVALID_PARAM_VALUE at the send and
// nothing was debited.
const PARAMETER_LABELS = [
  'INVALID_PARAM_VALUE',
  'INVALID_ARGUMENT',
  'INVALID_REQUEST_BODY',
  'MISSING_REQUIRED_PARAM',
  'BAD_REQUEST',
  'INVALID_PROTOCOL',
];
const FAKE_SECRET = 'gate-fake-api-secret-0123456789abcdef';
const SENDS = ['POST', '/api/v4/withdrawals'];

/** Prepare, then approve through confirmWithdrawal with the session's redaction of FAKE_SECRET. */
async function sendRedacted(rig) {
  const planned = await rig.prepare();
  const sent = await confirmWithdrawal({
    journal: rig.journal,
    withdrawalId: planned.withdrawalId,
    adapterFor: async () => ({ adapter: rig.adapter }),
    ask: async () => 'approved',
    hotWallet: async () => HOT_WALLET,
    makeChain: rig.chain,
    scrub: (text) => redact(String(text), [FAKE_SECRET]),
  });
  return { planned, sent };
}

test("Gate: a parameter label with HTTP 400 is refused, quotes Gate's message, and redacts a secret in it", async () => {
  for (const label of PARAMETER_LABELS) {
    const message = `Invalid value for address, key ${FAKE_SECRET}`;
    const state = freshState({ send: () => answer(400, { label, message }) });
    const rig = await withdrawRig('gate', routesFor('classic')(state));
    const { planned, sent } = await sendRedacted(rig);
    assert.equal(sent.status, 'refused', `${label}: ${JSON.stringify(sent)}`);
    assert.equal(sent.error, 'WITHDRAW_REFUSED', label);
    assert.equal(sent.exchangeCode, label);
    assert.equal(sent.nothingWithdrawn, true, label);
    assert.match(sent.message, /Nothing was withdrawn/);
    assert.ok(
      sent.exchangeText.includes('Gate says "Invalid value for address, key [redacted]"'),
      sent.exchangeText,
    );
    assert.ok(!JSON.stringify(sent).includes(FAKE_SECRET), `${label}: the result holds the secret`);
    assert.equal(rig.sent(...SENDS).length, 1);
    const file = fs.readFileSync(
      path.join(rig.journal.withdrawalsDir, `${planned.withdrawalId}.json`),
      'utf8',
    );
    assert.ok(!file.includes(FAKE_SECRET), `${label}: the record holds the secret`);
    const { record } = rig.journal.readWithdrawal(planned.withdrawalId);
    assert.equal(record.state, 'refused');
    assert.equal(record.outcome.exchangeCode, label);
    assert.match(record.outcome.exchangeText, /Gate says "Invalid value for address, key \[redacted\]"/);
  }
});

test('Gate: DUPLICATE_REQUEST, ORDER_EXISTS, and a parameter label with another HTTP status stay unknown', async () => {
  const cases = [
    [400, 'DUPLICATE_REQUEST'],
    [400, 'ORDER_EXISTS'],
    [500, 'INVALID_PARAM_VALUE'],
    [403, 'INVALID_PARAM_VALUE'],
    [400, 'SOMETHING_NEW'],
  ];
  for (const [status, label] of cases) {
    const state = freshState({ send: () => answer(status, { label, message: 'Invalid parameter value' }) });
    const rig = await withdrawRig('gate', routesFor('classic')(state));
    const { sent } = await prepareAndSend(rig);
    assert.equal(sent.status, 'unknown', `${status} ${label}: ${JSON.stringify(sent)}`);
    assert.equal(sent.nothingWithdrawn, undefined);
    assert.doesNotMatch(sent.message, /[Nn]othing was withdrawn/);
    assert.equal(rig.sent(...SENDS).length, 1);
  }
});
