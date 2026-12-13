// Spec "Hyperliquid and Aster in fundkit" v2, decision 8 and criterion 5: records written by the base branch
// (topup-auto-transfer at ecba25a, tests/fixtures/base-records/generate.mjs) read as before: topup_status,
// exchange_transfer_status and withdraw_status give the base branch's answers for them, and a plan of the eight
// exchanges has the same fields, hash and card as the base branch built for the same inputs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cardText } from '../src/card.mjs';
import { Journal } from '../src/journal.mjs';
import { NETWORKS } from '../src/networks.mjs';
import { buildPlan, planHash } from '../src/plan.mjs';
import { inspectRecord } from '../src/record.mjs';
import { createTopupTools } from '../src/tools/topup.mjs';
import { transferStatus } from '../src/transfers/run.mjs';
import { inspectTransfer } from '../src/transfers/record.mjs';
import { buildWithdrawalPlan, withdrawalCardText } from '../src/withdrawals/plan.mjs';
import { inspectWithdrawal } from '../src/withdrawals/record.mjs';
import { withdrawalStatus } from '../src/withdrawals/run.mjs';
import { BASE_NOW, fakeTopupWorld } from './fixtures/base-records/world.mjs';

const dir = new URL('./fixtures/base-records/', import.meta.url);
const read = (name) => JSON.parse(fs.readFileSync(new URL(name, dir), 'utf8'));
const topup = read('topup.json');
const transfer = read('transfer.json');
const withdrawal = read('withdrawal.json');
const answers = read('answers.json');

function journalWithFixtures() {
  const journal = new Journal(fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-base-')));
  journal.save(topup);
  journal.saveTransfer(transfer);
  journal.saveWithdrawal(withdrawal);
  return journal;
}

test('criterion 5: the three base-branch records are intact for the new checks', async () => {
  const journal = journalWithFixtures();
  const info = await inspectRecord(journal.read(topup.plan.planId));
  assert.equal(info.trusted, true, info.damage);
  assert.equal(info.transfer.token, NETWORKS.bsc.usdt);
  assert.equal(info.step2, null);
  assert.equal(inspectTransfer(journal.readTransfer(transfer.transferId)).trusted, true);
  assert.equal(inspectWithdrawal(journal.readWithdrawal(withdrawal.withdrawalId)).trusted, true);
});

test('criterion 5: topup_status, exchange_transfer_status and withdraw_status answer as on the base branch', async () => {
  const journal = journalWithFixtures();
  const tools = createTopupTools(fakeTopupWorld({ journal, plan: topup.plan, hash: topup.tx.hash }));
  assert.deepEqual(await tools.status({ planId: topup.plan.planId }), answers.topup_status);
  const notRead = async () => {
    throw new Error('not read');
  };
  assert.deepEqual(
    await transferStatus({ journal, transferId: transfer.transferId, adapterFor: notRead }),
    answers.exchange_transfer_status,
  );
  assert.deepEqual(
    await withdrawalStatus({
      journal,
      withdrawalId: withdrawal.withdrawalId,
      adapterFor: notRead,
      makeChain: () => {
        throw new Error('not read');
      },
    }),
    answers.withdraw_status,
  );
});

test('decision 8: a plan of the eight exchanges has the same fields, hash and card text as on the base branch', () => {
  const { plan } = topup;
  const rebuilt = buildPlan({
    exchange: plan.exchange,
    exchangeLabel: plan.exchangeLabel,
    network: NETWORKS.bsc,
    hotWallet: plan.hotWallet,
    deposit: plan.depositAddress,
    amount: plan.amount,
    amountUnits: BigInt(plan.amountUnits),
    balance: plan.hotWalletBalance,
    gas: plan.hotWalletGas,
    minimum: { known: true, value: plan.depositMinimum.value, field: plan.depositMinimum.field },
    thenToTrading: plan.thenToTrading,
    now: BASE_NOW,
  });
  const same = { ...rebuilt, planId: plan.planId };
  same.hash = planHash(same);
  assert.deepEqual(same, plan);
  assert.equal(cardText(plan), answers.topupCard);
  const wplan = withdrawal.plan;
  const wrebuilt = buildWithdrawalPlan({
    withdrawalId: wplan.withdrawalId,
    exchange: wplan.exchange,
    exchangeLabel: wplan.exchangeLabel,
    context: { mode: wplan.mode, modeText: wplan.modeText },
    source: { account: wplan.sourceAccount, label: wplan.sourceAccountLabel },
    network: NETWORKS.arbitrum,
    config: {
      chain: wplan.network.exchangeChain,
      fee: wplan.fee,
      feeField: wplan.feeField,
      minimum: wplan.minimum.value,
      minimumField: wplan.minimum.field,
      precision: wplan.precision,
      readAt: wplan.feeReadAt,
    },
    feeMode: wplan.feeMode,
    feeModeText: wplan.feeModeText,
    hotWallet: wplan.hotWallet,
    amount: wplan.amount,
    available: wplan.available,
    now: BASE_NOW,
  });
  assert.deepEqual(wrebuilt, wplan);
  assert.equal(withdrawalCardText(wplan), answers.withdrawalCard);
});
