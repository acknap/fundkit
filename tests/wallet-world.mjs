// A test world for the wallet exchanges (spec "Hyperliquid and Aster in fundkit" v2, criteria 7, 10, 11): anvil
// chains for BNB Smart Chain and Arbitrum One with the mock USDT, the USDC and CctpExtension stand-ins on Arbitrum
// One, a fake Doppler holding the hot-wallet key and the three exchange-wallet test keys (read by the real signer
// process), the pinned ccxt clients of Hyperliquid and Aster on a local transport, a fake Circle API (the injected
// `fetch`) and a fake HyperEVM chain (the injected `makeChain`). Nothing leaves the machine.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeAbiParameters, pad, parseTransaction } from 'viem';
import { CCTP_FORWARDER, CORE_DEPOSIT_WALLET, decodeDepositCall } from '../src/cctp.mjs';
import { MESSAGE_RECEIVED_TOPIC, MINT_AND_FORWARD_TOPIC } from '../src/cctp-proofs.mjs';
import { createChain } from '../src/chain.mjs';
import { HYPEREVM, NETWORKS } from '../src/networks.mjs';
import { installCctp, installUsdt, startAnvil } from './anvil.mjs';
import {
  ASTER_TEST_ADDRESS,
  body,
  connect,
  deliverSecret,
  FAKE_KEYS,
  HYPERLIQUID_TEST_ADDRESS,
  privateDir,
  startFakeDoppler,
  TEST_KEY,
  TEST_KEY_ADDRESS,
  testToken,
  WALLET_TEST_SECRETS,
} from './helpers.mjs';
import { wiredWallet } from './wired-wallet.mjs';
import { APPROVE, faultyProxy } from './world.mjs';

export { APPROVE };

const json = (status, payload) => ({ status, text: JSON.stringify(payload) });
const topic = (address) => pad(address.toLowerCase(), { size: 32 });

/**
 * The Circle message of a signed deposit `raw` as Circle reports it (decision 18 (g)), with `overrides` of the
 * message's own fields (status, forwardState, ...).
 */
export function circleMessage(raw, overrides = {}) {
  const tx = parseTransaction(raw);
  const { deposit } = decodeDepositCall(tx.data);
  return {
    eventNonce: overrides.eventNonce ?? `0x${'5d'.repeat(32)}`,
    cctpVersion: 2,
    status: 'complete',
    decodedMessage: {
      sourceDomain: '3',
      destinationDomain: '19',
      decodedMessageBody: {
        burnToken: NETWORKS.arbitrum.coins.USDC.contract.toLowerCase(),
        mintRecipient: CCTP_FORWARDER.toLowerCase(),
        amount: deposit.amount.toString(),
        messageSender: '0xa95d9c1f655341597c94393fddc30cf3c08e4fce',
        maxFee: deposit.maxFee.toString(),
        feeExecuted: deposit.maxFee.toString(),
        hookData: deposit.hookData,
      },
    },
    delayReason: null,
    forwardState: 'COMPLETE',
    forwardTxHash: `0x${'51'.repeat(32)}`,
    ...overrides,
  };
}

/**
 * The HyperEVM receipt of a mint (decision 18 (g)): MintAndForward of CctpForwarder to `recipient` with `destination`
 * and `minted` units, and MessageReceived with `nonce`. `blockNumber` is the block whose time the fake chain answers.
 */
export function mintReceipt({
  hash = `0x${'51'.repeat(32)}`,
  recipient = HYPERLIQUID_TEST_ADDRESS,
  destination = 0,
  minted,
  nonce = `0x${'5d'.repeat(32)}`,
  status = 'success',
  blockNumber = 777n,
}) {
  return {
    transactionHash: hash,
    status,
    blockNumber,
    logs: [
      {
        address: '0x81d40f21f12a8f0e3252bccb954d722d4c464b64',
        topics: [MESSAGE_RECEIVED_TOPIC, topic(CCTP_FORWARDER), nonce, pad('0x3e8', { size: 32 })],
        data: '0x',
      },
      {
        address: CCTP_FORWARDER.toLowerCase(),
        topics: [
          MINT_AND_FORWARD_TOPIC,
          topic(recipient),
          topic(CORE_DEPOSIT_WALLET),
          topic('0xb88339cb7199b77e23db6e890353e22632ba630f'),
        ],
        data: encodeAbiParameters([{ type: 'uint32' }, { type: 'uint256' }], [destination, minted]),
      },
    ],
  };
}

/** The ledger row HyperCore writes for a CCTP credit of `amount` (a decimal string) at `time` (ms). */
export function ledgerSend({
  amount,
  time,
  hash = `0x${'83'.repeat(32)}`,
  user = CORE_DEPOSIT_WALLET,
  destination = HYPERLIQUID_TEST_ADDRESS,
}) {
  return {
    time,
    hash,
    delta: {
      type: 'send',
      user: user.toLowerCase(),
      destination: destination.toLowerCase(),
      sourceDex: 'spot',
      destinationDex: '',
      token: 'USDC',
      amount,
      usdcValue: amount,
      fee: '0.0',
      nativeTokenFee: '0.0',
      nonce: 6929462,
      feeToken: '',
    },
  };
}

/**
 * One wallet world. Options: `secrets` (Doppler secrets added to the hot wallet and the three exchange wallets),
 * `usdc` (the hot wallet's USDC on Arbitrum One), `usdt` (its USDT on both chains), `arbitrumFault` (a faultyProxy fault
 * in front of Arbitrum One), `asterRoutes` (the Aster ccxt routes), `elicit`, `asterStepWaitMs`.
 */
export async function walletWorld(t, options = {}) {
  const chains = {};
  for (const key of ['bsc', 'arbitrum']) {
    const network = NETWORKS[key];
    const anvil = await startAnvil({ chainId: network.chainId });
    t.after(() => anvil.stop());
    const usdt = await installUsdt(anvil, network);
    const [whole, fraction = ''] = (options.usdt ?? '20').split('.');
    await usdt.mint(TEST_KEY_ADDRESS, BigInt(whole + fraction.padEnd(network.decimals, '0')));
    chains[key] = { anvil, usdt, network };
  }
  const cctp = await installCctp(chains.arbitrum.anvil);
  const [whole, fraction = ''] = (options.usdc ?? '20').split('.');
  await cctp.usdc.mint(TEST_KEY_ADDRESS, BigInt(whole + fraction.padEnd(6, '0')));
  const proxy = await faultyProxy(chains.arbitrum.anvil.url, options.arbitrumFault ?? null);
  t.after(() => proxy.close());

  const token = testToken();
  const doppler = await startFakeDoppler({
    token,
    secrets: {
      ...FAKE_KEYS,
      HOT_WALLET_PRIVATE_KEY: TEST_KEY,
      ...WALLET_TEST_SECRETS,
      ...(options.secrets ?? {}),
    },
  });
  t.after(() => doppler.close());
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fundkit-state-'));

  // Hyperliquid's info endpoint: the wallet's mode and balance, and the ledger rows of `scenario.ledger`.
  const scenario = {
    mode: 'unifiedAccount',
    spot: [{ coin: 'USDC', token: 0, total: '100.0', hold: '0.0', entryNtl: '0.0' }],
    withdrawable: '100.0',
    ledger: [],
    exchange: () => ({ status: 'ok', response: { type: 'default' } }),
    fees: () =>
      json(200, [
        { finalityThreshold: 1000, minimumFee: 0, forwardFee: { low: 200000, med: 200000, high: 200000 } },
        { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 200000, med: 200000, high: 200000 } },
      ]),
    messages: () => json(404, { error: 'Message not found' }),
    hyperEvm: { receipts: {}, blockTime: 1797000000n },
  };
  const hyperliquid = await wiredWallet('hyperliquid', {
    'POST /info': (request) => {
      const { type } = request.body;
      if (type === 'userAbstraction') return JSON.stringify(scenario.mode);
      if (type === 'spotClearinghouseState') return { balances: scenario.spot };
      if (type === 'clearinghouseState') return { withdrawable: scenario.withdrawable, assetPositions: [] };
      if (type === 'userNonFundingLedgerUpdates') {
        return scenario.ledger.filter(
          (row) =>
            row.time >= request.body.startTime &&
            (request.body.endTime === undefined || row.time <= request.body.endTime),
        );
      }
      throw new Error(`unexpected info ${type}`);
    },
    'POST /exchange': (request) => scenario.exchange(request),
  });
  const aster = await wiredWallet('aster', options.asterRoutes ?? {});
  const circleRequests = [];
  const fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    circleRequests.push({ url, method: init.method ?? 'GET' });
    assert.equal(parsed.host, 'iris-api.circle.com');
    const out = parsed.pathname.startsWith('/v2/burn/USDC/fees/')
      ? scenario.fees(parsed)
      : scenario.messages(parsed.searchParams.get('transactionHash'));
    return new Response(out.text, { status: out.status, headers: { 'content-type': 'application/json' } });
  };
  const hyperEvm = {
    network: HYPEREVM,
    async receipt(hash) {
      const answer = scenario.hyperEvm.receipts[hash.toLowerCase()];
      if (answer instanceof Error) throw answer;
      return answer ?? null;
    },
    async block() {
      return { timestamp: scenario.hyperEvm.blockTime };
    },
  };
  const env = {
    PATH: process.env.PATH,
    FUNDKIT_DOPPLER_API: doppler.url,
    FUNDKIT_STATE_DIR: stateDir,
    FUNDKIT_RPC_BSC: chains.bsc.anvil.url,
    FUNDKIT_RPC_ARBITRUM: proxy.url,
  };
  const logs = [];
  const answers = { elicit: options.elicit ?? APPROVE };
  const clock = { offsetMs: 0 };
  const open = async ({ startSigner } = {}) => {
    const session = await connect(
      {
        env,
        makeExchangeClient: async (exchange) =>
          ({ hyperliquid: hyperliquid.client, aster: aster.client })[exchange],
        makeChain: (network) => (network.key === 'hyperevm' ? hyperEvm : createChain(network, { env })),
        fetch,
        now: () => Date.now() + clock.offsetMs,
        write: (line) => logs.push(line),
        ...(startSigner ? { startSigner } : {}),
        ...(options.asterStepWaitMs === undefined ? {} : { asterStepWaitMs: options.asterStepWaitMs }),
      },
      { elicit: (params) => answers.elicit(params) },
    );
    t.after(() => session.close());
    const started = body(
      await session.call('fundkit_credentials', { provider: 'doppler', exchanges: ['hyperliquid', 'aster'] }),
    );
    const ready = body(
      await session.call('fundkit_secret_submit', {
        stepId: started.secretStep.stepId,
        file: deliverSecret(privateDir(), token),
      }),
    );
    assert.equal(ready.status, 'ready', JSON.stringify(ready));
    return session;
  };
  return {
    chains,
    cctp,
    proxy,
    scenario,
    hyperliquid,
    aster,
    circleRequests,
    hyperEvm,
    env,
    open,
    stateDir,
    logs,
    answers,
    clock,
    doppler,
    token,
    asterWallet: ASTER_TEST_ADDRESS,
  };
}
