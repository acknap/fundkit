// The checks every withdrawal adapter must pass (Phase C, step 4), run per exchange and mode on a real pinned
// ccxt client with a local transport. Each exchange's test file gives its wired routes and the exchange's own
// details; the checks are: the plan and its network choice, the configuration holds, the exact request, each
// documented refusal, the unknown answers, the statuses (and arrival on a fake chain), and finding a withdrawal
// again after a lost answer.

import assert from 'node:assert/strict';
import test from 'node:test';
import { NETWORKS } from '../src/networks.mjs';
import {
  answer,
  fakeChain,
  HOT_WALLET,
  lost,
  prepareAndSend,
  receiptPaying,
  TX,
  withdrawRig,
} from './withdraw-rig.mjs';

export { answer, HOT_WALLET, lost, TX };

/**
 * A fresh state for the routes: per network `{}` (listed, enabled), `null` (not listed) or overrides
 * ({enabled: false}, {percent: '0.01'}, {fee}, {min}); `free` the source account's USDT; `history` the
 * exchange's withdrawal rows (the send handler appends one); `send` an override of the send handler.
 */
export function freshState(extra = {}) {
  return { bsc: {}, arbitrum: {}, free: '100', history: [], send: null, ...extra };
}

/**
 * `spec`: {exchange, label, feeMode, modes: [{name, mode, source, routes(state), sendRoute?}], sendRoute ('POST /path'),
 * expectRequest(sent, plan) (assertions on the merged request parameters), refusal(code) (a route handler),
 * refusals: [[code, error, permission?]], undocumented (a code), statuses: {pending, failed, success, unknown},
 * setStatus(row, status, {tx, reason}), byClientId (a lost answer is found by fundkit's id), fee (the fee the
 * routes publish), percentFee (whether the exchange publishes a percentage or extra fee part)}.
 */
export function withdrawContract(spec) {
  for (const mode of spec.modes) {
    const name = `${spec.label} ${mode.name}`;
    const make = async (extra = {}) => {
      const state = freshState(extra);
      const rig = await withdrawRig(spec.exchange, mode.routes(state));
      return { rig, state };
    };

    test(`${name}: plan fields, BSC first, the fee mode and the source account`, async () => {
      const { rig } = await make();
      const planned = await rig.prepare({ amount: '10' });
      assert.equal(planned.status, 'planned', JSON.stringify(planned));
      const { plan } = planned;
      const first = NETWORKS.bsc.ids[spec.exchange] === null ? 'arbitrum' : 'bsc';
      assert.equal(plan.network.key, first);
      assert.equal(plan.network.exchangeChain, NETWORKS[first].ids[spec.exchange]);
      assert.deepEqual([plan.mode, plan.sourceAccount], [mode.mode, mode.source]);
      assert.deepEqual([plan.fee, plan.feeMode], [spec.fee, spec.feeMode]);
      assert.equal(plan.hotWallet, HOT_WALLET);
      assert.equal(plan.available.amount, '100');
      assert.equal(rig.sent(...(mode.sendRoute ?? spec.sendRoute).split(' ')).length, 0);
    });

    test(`${name}: network choice (disabled, unlisted, none, named) and the configuration holds`, async () => {
      if (NETWORKS.bsc.ids[spec.exchange] !== null) {
        const disabled = await make({ bsc: { enabled: false } });
        assert.equal((await disabled.rig.prepare()).plan?.network.key, 'arbitrum');
        const named = await disabled.rig.prepare({ network: 'bsc' });
        assert.equal(named.error, 'WITHDRAW_DISABLED', JSON.stringify(named));
        assert.match(named.message, /Nothing was withdrawn/);
        const unlisted = await make({ bsc: null });
        assert.equal((await unlisted.rig.prepare()).plan?.network.key, 'arbitrum');
        assert.equal((await unlisted.rig.prepare({ network: 'bsc' })).error, 'NETWORK_NOT_LISTED');
      } else {
        const { rig } = await make();
        assert.equal((await rig.prepare({ network: 'bsc' })).error, 'NETWORK_NOT_LISTED');
      }
      const none = await make({ bsc: { enabled: false }, arbitrum: { enabled: false } });
      assert.equal((await none.rig.prepare()).error, 'NO_NETWORK_ENABLED');
      if (spec.percentFee) {
        const percent = await make({ bsc: { percent: '0.001' }, arbitrum: { percent: '0.001' } });
        const held = await percent.rig.prepare();
        assert.equal(held.error, 'WITHDRAW_FEE_UNREADABLE', JSON.stringify(held));
      }
      const numberFee = await make({ bsc: { fee: 1 }, arbitrum: { fee: 1 } });
      assert.equal((await numberFee.rig.prepare()).error, 'WITHDRAW_FEE_UNREADABLE');
      const { rig } = await make({ free: '10.5' });
      // A deducted fee is sent with the amount, so the minimum is decided on amount + fee (decision 6).
      const below = spec.feeMode === 'deducted' ? '0.1' : '0.5';
      assert.equal((await rig.prepare({ amount: below })).error, 'WITHDRAW_BELOW_MINIMUM');
      assert.equal((await rig.prepare({ amount: '10' })).error, 'WITHDRAW_EXCEEDS_AVAILABLE');
      assert.equal(
        (await rig.prepare({ amount: '1.0000001', network: 'arbitrum' })).error,
        'AMOUNT_TOO_PRECISE',
      );
    });

    test(`${name}: the exact request to the hot wallet, then pending`, async () => {
      const { rig } = await make();
      const { planned, sent } = await prepareAndSend(rig, { amount: '12.5' });
      assert.equal(sent.status, 'pending', JSON.stringify(sent));
      const requests = rig.sent(...(mode.sendRoute ?? spec.sendRoute).split(' '));
      assert.equal(requests.length, 1);
      const record = rig.journal.readWithdrawal(planned.withdrawalId).record;
      spec.expectRequest(requests[0], planned.plan, record, mode);
    });

    test(`${name}: each documented refusal is refused with its cause; nothing was withdrawn`, async () => {
      for (const [code, error, permission] of spec.refusals) {
        const { rig } = await make({ send: spec.refusal(code) });
        const { sent } = await prepareAndSend(rig);
        assert.equal(sent.status, 'refused', `${code}: ${JSON.stringify(sent)}`);
        assert.equal(sent.error, error, String(code));
        assert.equal(sent.nothingWithdrawn, true);
        assert.match(sent.message, /Nothing was withdrawn/);
        if (permission) assert.equal(sent.permission, permission, String(code));
        if (error === 'WITHDRAW_ADDRESS_NOT_ALLOWED') assert.match(sent.message, /docs\/secrets\.md/);
      }
    });

    test(`${name}: an undocumented code, an HTTP 5XX and a lost answer are unknown`, async () => {
      for (const handler of [spec.refusal(spec.undocumented), answer(502, { error: 'bad gateway' }), lost]) {
        const { rig } = await make({ send: handler });
        const { sent } = await prepareAndSend(rig);
        assert.equal(sent.status, 'unknown', JSON.stringify(sent));
        assert.equal(sent.nothingWithdrawn, undefined);
        assert.doesNotMatch(sent.message, /[Nn]othing was withdrawn/);
        assert.equal(rig.sent(...(mode.sendRoute ?? spec.sendRoute).split(' ')).length, 1);
      }
    });

    test(`${name}: documented statuses, arrival on chain, an undocumented status`, async () => {
      for (const status of spec.statuses.pending) {
        const { rig, state } = await make();
        const { planned } = await prepareAndSend(rig);
        spec.setStatus(state.history[0], status, {});
        assert.equal((await rig.status(planned.withdrawalId)).status, 'pending', String(status));
      }
      for (const status of spec.statuses.failed) {
        const { rig, state } = await make();
        const { planned } = await prepareAndSend(rig);
        spec.setStatus(state.history[0], status, { reason: 'risk control' });
        const failed = await rig.status(planned.withdrawalId);
        assert.equal(failed.status, 'failed', `${status}: ${JSON.stringify(failed)}`);
        assert.match(failed.message, /failed/);
      }
      for (const status of spec.statuses.success) {
        const { rig, state } = await make();
        const { planned } = await prepareAndSend(rig, { network: 'arbitrum' });
        spec.setStatus(state.history[0], status, { tx: TX });
        rig.chain = fakeChain({
          receipts: {
            [TX]: receiptPaying({ token: NETWORKS.arbitrum.usdt, to: HOT_WALLET, value: 10_000_000n }),
          },
        });
        const arrived = await rig.status(planned.withdrawalId);
        assert.equal(arrived.status, 'arrived', `${status}: ${JSON.stringify(arrived)}`);
        assert.equal(arrived.arrivedAmount, '10');
        // Success without a hash: pending with the note.
        const other = await make();
        const second = await prepareAndSend(other.rig);
        spec.setStatus(other.state.history[0], status, { tx: 'internal transfer' });
        const noHash = await other.rig.status(second.planned.withdrawalId);
        assert.equal(noHash.status, 'pending', JSON.stringify(noHash));
        assert.match(noHash.message, /no on-chain transaction hash/);
      }
      if (spec.statuses.unknown !== undefined) {
        const { rig, state } = await make({ send: lost });
        const { planned } = await prepareAndSend(rig);
        state.history.push(spec.lostRow(state, planned));
        spec.setStatus(state.history[0], spec.statuses.unknown, {});
        const odd = await rig.status(planned.withdrawalId);
        assert.equal(odd.status, 'unknown', JSON.stringify(odd));
      }
    });

    test(`${name}: after a lost answer the withdrawal is found again, never sent twice`, async () => {
      const { rig, state } = await make({ send: lost });
      const { planned, sent } = await prepareAndSend(rig);
      assert.equal(sent.status, 'unknown');
      const none = await rig.status(planned.withdrawalId);
      assert.equal(none.status, 'unknown', JSON.stringify(none));
      state.history.push(spec.lostRow(state, planned));
      const found = await rig.status(planned.withdrawalId);
      assert.equal(found.status, 'pending', JSON.stringify(found));
      assert.equal((await rig.confirm(planned.withdrawalId)).status, 'pending');
      assert.equal(rig.sent(...(mode.sendRoute ?? spec.sendRoute).split(' ')).length, 1);
    });
  }
}
