// Writes the base-branch records of criterion 5 (spec "Hyperliquid and Aster in fundkit", v2) and the answers
// the base branch gives for them. Run once with the code of topup-auto-transfer at
// ecba25ad55b0e01ab3e87a1bc889f5acd2f8a4d5 (`node tests/fixtures/base-records/generate.mjs`); its output is
// committed next to it and read by tests/base-records.test.mjs. Running it again with later code would only
// reproduce what that code writes, so the committed files are the reference, not this script.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeFunctionData, erc20Abi, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Journal } from '../../../src/journal.mjs';
import { NETWORKS } from '../../../src/networks.mjs';
import { cardText } from '../../../src/card.mjs';
import { buildPlan } from '../../../src/plan.mjs';
import { createTopupTools } from '../../../src/tools/topup.mjs';
import { transferStatus } from '../../../src/transfers/run.mjs';
import { buildWithdrawalPlan, withdrawalCardText } from '../../../src/withdrawals/plan.mjs';
import { withdrawalStatus } from '../../../src/withdrawals/run.mjs';
import { BASE_NOW, fakeTopupWorld, TEST_KEY } from './world.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-base-'));
const journal = new Journal(stateDir);
const network = NETWORKS.bsc;
const account = privateKeyToAccount(TEST_KEY);

const plan = buildPlan({
  exchange: 'binance',
  exchangeLabel: 'Binance',
  network,
  hotWallet: account.address,
  deposit: {
    address: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
    source: 'Binance GET /sapi/v1/capital/deposit/address',
    readAt: new Date(BASE_NOW).toISOString(),
  },
  amount: '2.5',
  amountUnits: 2_500_000_000_000_000_000n,
  balance: '10',
  gas: { symbol: 'BNB', balance: '1', estimatedFee: '0.0001', enough: true },
  minimum: { known: true, value: '0.01', field: 'depositMin' },
  thenToTrading: { account: 'FUTURES', mode: 'classic', depositAccount: null, depositCreditsTrading: false },
  now: BASE_NOW,
});
const raw = await account.signTransaction({
  chainId: network.chainId,
  type: 'eip1559',
  nonce: 7,
  to: network.usdt,
  value: 0n,
  gas: 100_000n,
  maxFeePerGas: 2_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
  data: encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [plan.depositAddress.address, BigInt(plan.amountUnits)],
  }),
});
const topup = {
  version: 1,
  state: 'broadcast',
  plan,
  nonceReservation: { planId: plan.planId, planHash: plan.hash, chainId: network.chainId, nonce: 7 },
  tx: { raw, hash: keccak256(raw), signedAt: new Date(BASE_NOW + 60_000).toISOString() },
  broadcastAt: new Date(BASE_NOW + 61_000).toISOString(),
};
journal.save(topup);

const transfer = {
  version: 1,
  kind: 'transfer',
  transferId: 'tr-0123456789abcdef0123456789abcdef',
  exchange: 'bybit',
  mode: 'unified',
  direction: 'to_trading',
  from: 'FUND',
  to: 'UNIFIED',
  amount: '3',
  requested: '3',
  limit: { amount: '10', field: 'transferBalance' },
  clientId: '01234567-89ab-cdef-0123-456789abcdef',
  createdAt: new Date(BASE_NOW).toISOString(),
  origin: null,
  state: 'done',
  outcome: {
    state: 'done',
    exchangeId: '01234567-89ab-cdef-0123-456789abcdef',
    checkedAt: new Date(BASE_NOW + 1000).toISOString(),
  },
};
journal.saveTransfer(transfer);

const wplan = buildWithdrawalPlan({
  withdrawalId: 'wd-0123456789abcdef0123456789abcdef',
  exchange: 'okx',
  exchangeLabel: 'OKX',
  context: { mode: 'classic', modeText: 'Classic' },
  source: { account: '6', label: 'funding' },
  network: NETWORKS.arbitrum,
  config: {
    chain: 'USDT-Arbitrum One',
    fee: '0.1',
    feeField: 'fee',
    minimum: '1',
    minimumField: 'minWd',
    precision: 6,
    readAt: new Date(BASE_NOW).toISOString(),
  },
  feeMode: 'on_top',
  feeModeText: 'OKX takes the fee on top (amt is what arrives)',
  hotWallet: account.address,
  amount: '4',
  available: { amount: '20', field: 'availBal', readAt: new Date(BASE_NOW).toISOString() },
  now: BASE_NOW,
});
const withdrawal = {
  version: 1,
  kind: 'withdrawal',
  withdrawalId: wplan.withdrawalId,
  exchange: 'okx',
  state: 'arrived',
  plan: wplan,
  createdAt: wplan.createdAt,
  journaledAt: new Date(BASE_NOW + 30_000).toISOString(),
  clientId: 'fk0123456789abcdef0123456789abcde',
  outcome: {
    state: 'arrived',
    exchangeId: '12345',
    exchangeSuccess: true,
    txHash: `0x${'cd'.repeat(32)}`,
    arrivedAmount: '4',
    arrivedUnits: '4000000',
    blockNumber: '99',
    checkedAt: new Date(BASE_NOW + 300_000).toISOString(),
  },
};
journal.saveWithdrawal(withdrawal);

const tools = createTopupTools(fakeTopupWorld({ journal, plan, hash: topup.tx.hash }));
const answers = {
  topup_status: await tools.status({ planId: plan.planId }),
  exchange_transfer_status: await transferStatus({
    journal,
    transferId: transfer.transferId,
    adapterFor: async () => {
      throw new Error('not read');
    },
  }),
  withdraw_status: await withdrawalStatus({
    journal,
    withdrawalId: wplan.withdrawalId,
    adapterFor: async () => {
      throw new Error('not read');
    },
    makeChain: () => {
      throw new Error('not read');
    },
  }),
};
answers.topupCard = cardText(plan);
answers.withdrawalCard = withdrawalCardText(wplan);
const write = (name, value) => fs.writeFileSync(path.join(here, name), `${JSON.stringify(value, null, 2)}\n`);
write('topup.json', topup);
write('transfer.json', transfer);
write('withdrawal.json', withdrawal);
write('answers.json', answers);
console.log('written to', here);
