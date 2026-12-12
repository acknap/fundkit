// Phase C, step 4c: OKX withdrawals from the funding account (6) on chain (dest=4), `amt` excluding the fee, with
// a clientId, on a real pinned ccxt client with a local transport. OKX lists no USDT on BSC: Arbitrum One only.

import assert from 'node:assert/strict';
import { NETWORKS } from '../src/networks.mjs';
import { answer, HOT_WALLET, withdrawContract } from './withdraw-contract.mjs';

const ok = (data) => ({ code: '0', msg: '', data });
const fail = (code) => answer(200, { code: String(code), msg: 'refused', data: [] });

let ids = 0;
function routes(state) {
  const arbitrum = state.arbitrum;
  return {
    'GET /api/v5/account/config': ok([{ acctLv: '2' }]),
    'GET /api/v5/asset/balances': ok([{ ccy: 'USDT', availBal: state.free, bal: state.free }]),
    'GET /api/v5/asset/currencies': ok([
      {
        ccy: 'USDT',
        chain: 'USDT-ERC20',
        canWd: true,
        fee: '3',
        minWd: '2',
        wdTickSz: '6',
        ctAddr: '0xdac17f958d2ee523a2206206994597c13d831ec7',
        burningFeeRate: '',
      },
      ...(arbitrum === null
        ? []
        : [
            {
              ccy: 'USDT',
              chain: NETWORKS.arbitrum.ids.okx,
              canWd: arbitrum.enabled !== false,
              fee: arbitrum.fee ?? '0.8',
              minWd: '1',
              wdTickSz: '6',
              ctAddr: NETWORKS.arbitrum.usdt.slice(-6).toLowerCase(),
              burningFeeRate: arbitrum.percent ?? '',
              minFee: '0.8',
              maxFee: '0.8',
            },
          ]),
    ]),
    'POST /api/v5/asset/withdrawal': (request) => {
      if (state.send) return state.send(request);
      ids += 1;
      state.history.push(row(request.body, String(ids)));
      return ok([
        {
          wdId: String(ids),
          ccy: 'USDT',
          clientId: request.body.clientId,
          amt: request.body.amt,
          chain: request.body.chain,
        },
      ]);
    },
    'GET /api/v5/asset/withdrawal-history': (request) =>
      ok(
        state.history.filter(
          (entry) =>
            (!request.query.clientId || entry.clientId === request.query.clientId) &&
            (!request.query.wdId || entry.wdId === request.query.wdId),
        ),
      ),
  };
}

function row(body, wdId) {
  return {
    ccy: 'USDT',
    chain: body.chain,
    amt: body.amt,
    to: body.toAddr,
    clientId: body.clientId,
    txId: '',
    fee: '0.8',
    feeCcy: 'USDT',
    state: '0',
    ts: String(Date.now()),
    wdId,
    note: '',
  };
}

withdrawContract({
  exchange: 'okx',
  label: 'OKX',
  feeMode: 'on_top',
  fee: '0.8',
  percentFee: true,
  modes: [{ name: 'acctLv 2', mode: 'acctLv-2', source: '6', routes }],
  sendRoute: 'POST /api/v5/asset/withdrawal',
  expectRequest(sent, plan, record) {
    assert.deepEqual(
      {
        ccy: sent.ccy,
        amt: sent.amt,
        dest: sent.dest,
        toAddr: sent.toAddr,
        chain: sent.chain,
        clientId: sent.clientId,
      },
      {
        ccy: 'USDT',
        amt: '12.5',
        dest: '4',
        toAddr: HOT_WALLET,
        chain: 'USDT-Arbitrum One',
        clientId: record.clientId,
      },
    );
    assert.match(sent.clientId, /^[0-9a-f]{32}$/);
  },
  refusal: (code) => () => fail(code),
  refusals: [
    [58350, 'WITHDRAW_EXCEEDS_AVAILABLE'],
    [58229, 'WITHDRAW_EXCEEDS_AVAILABLE'],
    [58206, 'WITHDRAW_BELOW_MINIMUM'],
    [58205, 'WITHDRAW_LIMIT_EXCEEDED'],
    [58405, 'WITHDRAW_DISABLED'],
    [58214, 'WITHDRAW_DISABLED'],
    [58010, 'WITHDRAW_DISABLED'],
    [58207, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [58203, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [58239, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [58254, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [58248, 'WITHDRAW_ADDRESS_NOT_ALLOWED'],
    [50030, 'WITHDRAW_PERMISSION_MISSING', 'Withdraw'],
    [50120, 'WITHDRAW_PERMISSION_MISSING', 'Withdraw'],
    [50110, 'WITHDRAW_PERMISSION_MISSING', "this server's IP on the key's IP whitelist"],
    [58201, 'WITHDRAW_LIMIT_EXCEEDED'],
    [58256, 'WITHDRAW_LIMIT_EXCEEDED'],
    [58257, 'WITHDRAW_LIMIT_EXCEEDED'],
    [58258, 'WITHDRAW_LIMIT_EXCEEDED'],
    [58219, 'WITHDRAW_LOCKED'],
  ],
  undocumented: 58404,
  statuses: {
    pending: ['19', '17', '10', '0', '4', '5', '6', '8', '9', '12', '7', '1', '15', '16', '-3'],
    failed: ['-2', '-1'],
    success: ['2'],
    unknown: '3',
  },
  setStatus(entry, status, { tx }) {
    entry.state = status;
    if (tx !== undefined) entry.txId = tx;
  },
  lostRow: (state, planned) =>
    row(
      {
        chain: planned.plan.network.exchangeChain,
        amt: planned.plan.amount,
        toAddr: HOT_WALLET,
        clientId: planned.withdrawalId.slice(3),
      },
      '555',
    ),
});
