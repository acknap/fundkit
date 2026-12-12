// Phase C, step 5 (decision 8), on anvil: `arrived` needs the exchange's documented success AND the transaction with
// the exchange's hash, read on the plan's network, succeeded and holds a USDT transfer from the plan's token
// contract to the hot wallet; the arrived amount comes from the chain. A hash that pays another address or a
// reverted transaction is unknown; an unmined hash, a non-hash transaction id and an unreadable RPC stay pending.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createWalletClient, encodeFunctionData, erc20Abi, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createChain } from '../src/chain.mjs';
import { NETWORKS } from '../src/networks.mjs';
import { installUsdt, startAnvil } from './anvil.mjs';
import { answer, HOT_WALLET, prepareAndSend, withdrawRig } from './withdraw-rig.mjs';

/** anvil's default account 2 plays the exchange's hot wallet. */
const EXCHANGE_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const OTHER = '0x000000000000000000000000000000000000dEaD';
const network = NETWORKS.arbitrum;

function routes(history) {
  return {
    'GET /sapi/v1/portfolio/account': answer(400, {
      code: -21001,
      msg: 'Request ID is not a Portfolio Margin Account.',
    }),
    'POST /sapi/v3/asset/getUserAsset': [{ asset: 'USDT', free: '100', locked: '0' }],
    'GET /sapi/v1/capital/config/getall': [
      {
        coin: 'USDT',
        networkList: [
          {
            network: 'ARBITRUM',
            contractAddress: network.usdt,
            withdrawEnable: true,
            withdrawFee: '0.1',
            withdrawMin: '1',
            withdrawIntegerMultiple: '0.000001',
          },
        ],
      },
    ],
    'POST /sapi/v1/capital/withdraw/apply': (request) => {
      const params = { ...request.query, ...(request.body ?? {}) };
      history.push({
        id: 'b1',
        status: 4,
        address: params.address,
        withdrawOrderId: params.withdrawOrderId,
        txId: '',
        transactionFee: '0.1',
      });
      return { id: 'b1' };
    },
    'GET /sapi/v1/capital/withdraw/history': () => history,
  };
}

/**
 * WhiteBIT on Arbitrum One whose history rows carry the id as `uniqueId` and whose filtered read (`unique_id`) lists
 * no row (spec version 2, decision 5): the withdrawal is found by the second read, without an id filter.
 */
function whitebitRoutes(history) {
  const id = network.ids.whitebit;
  return {
    'POST /api/v4/main-account/balance': { main_balance: '100', pending_deposit_amount: '0' },
    'GET /api/v4/public/assets': {
      USDT: {
        can_withdraw: true,
        min_withdraw: '1',
        networks: { deposits: [id], withdraws: [id], default: 'ERC20' },
        limits: { withdraw: { [id]: { min: '1' } }, deposit: {} },
        currency_precision: 6,
      },
    },
    'GET /api/v4/public/fee': {
      [`USDT (${id})`]: {
        is_withdrawal: true,
        is_api_withdrawal: true,
        withdraw: { fixed: '1', flex: null },
      },
    },
    'POST /api/v4/main-account/withdraw-pay': (request) => {
      history.push({
        address: request.body.address,
        uniqueId: request.body.uniqueId,
        amount: request.body.amount,
        fee: '1',
        status: 1,
        network: request.body.network,
        transactionHash: null,
      });
      return { status: 201, text: '[]' };
    },
    'POST /api/v4/main-account/history': (request) => {
      const records = request.body.unique_id ? [] : history;
      return { limit: 100, offset: 0, records, total: records.length };
    },
  };
}

test(
  'arrival on chain: paid, paid elsewhere, reverted, unmined, no hash, RPC down; a WhiteBIT row with uniqueId',
  { timeout: 120_000 },
  async (t) => {
    const anvil = await startAnvil({ chainId: network.chainId });
    t.after(() => anvil.stop());
    const usdt = await installUsdt(anvil, network);
    const exchange = privateKeyToAccount(EXCHANGE_KEY);
    await usdt.mint(exchange.address, 1_000_000_000n);
    const chainDef = {
      id: network.chainId,
      name: 'anvil',
      nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 },
      rpcUrls: { default: { http: [anvil.url] } },
    };
    const wallet = createWalletClient({
      account: exchange,
      chain: chainDef,
      transport: http(anvil.url, { retryCount: 0 }),
    });
    const pay = async (to, units, options = {}) => {
      const hash = await wallet.sendTransaction({
        to: network.usdt,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, units] }),
        ...options,
      });
      await anvil.client.waitForTransactionReceipt({ hash });
      return hash;
    };
    const env = { FUNDKIT_RPC_ARBITRUM: anvil.url };

    async function withdrawalWith(txId, { rpc = env } = {}) {
      const history = [];
      const rig = await withdrawRig('binance', routes(history));
      rig.chain = (net) => createChain(net, { env: rpc });
      const { planned, sent } = await prepareAndSend(rig, { amount: '10' });
      assert.equal(sent.status, 'pending', JSON.stringify(sent));
      history[0].status = 6;
      history[0].txId = txId;
      return rig.status(planned.withdrawalId);
    }

    // The exchange's transaction pays the hot wallet 9.9 USDT: arrived with the chain's amount and the record's fee.
    const paid = await pay(HOT_WALLET, 9_900_000n);
    const arrived = await withdrawalWith(paid);
    assert.equal(arrived.status, 'arrived', JSON.stringify(arrived));
    assert.equal(arrived.arrivedAmount, '9.9');
    assert.equal(arrived.exchangeFee, '0.1');
    assert.equal(arrived.txHash, paid);
    assert.match(arrived.message, /9\.9 USDT arrived/);
    // Without the 0x prefix the hash reads the same.
    assert.equal((await withdrawalWith(paid.slice(2))).status, 'arrived');

    // A hash that pays another address: unknown, never arrived.
    const elsewhere = await pay(OTHER, 10_000_000n);
    const notOurs = await withdrawalWith(elsewhere);
    assert.equal(notOurs.status, 'unknown', JSON.stringify(notOurs));
    assert.match(notOurs.message, /no USDT transfer/);

    // A reverted transaction (more than the sender holds, gas given so it is mined): not arrived.
    const reverted = await pay(HOT_WALLET, 10n ** 30n, { gas: 100_000n });
    const receipt = await anvil.client.getTransactionReceipt({ hash: reverted });
    assert.equal(receipt.status, 'reverted');
    const failedTx = await withdrawalWith(reverted);
    assert.equal(failedTx.status, 'unknown', JSON.stringify(failedTx));
    assert.match(failedTx.message, /reverted/);

    // An unmined hash: pending with the note.
    const unmined = await withdrawalWith(`0x${'12'.repeat(32)}`);
    assert.equal(unmined.status, 'pending', JSON.stringify(unmined));
    assert.match(unmined.message, /not mined/);

    // A transaction id that is not a 32-byte hash (an internal transfer text): pending, quoting it.
    const internal = await withdrawalWith('Internal transfer');
    assert.equal(internal.status, 'pending');
    assert.match(internal.message, /"Internal transfer"/);

    // The RPC cannot be read: pending, the chain was not read.
    const down = await withdrawalWith(paid, { rpc: { FUNDKIT_RPC_ARBITRUM: 'http://127.0.0.1:9' } });
    assert.equal(down.status, 'pending', JSON.stringify(down));
    assert.match(down.message, /chain was not read/);

    // WhiteBIT: a history row that carries the id as `uniqueId`, found by the second read, with a success status and
    // the hash of a transaction that pays the hot wallet: arrived, with the chain's amount and the record's fee.
    const whitebitHistory = [];
    const whitebit = await withdrawRig('whitebit', whitebitRoutes(whitebitHistory));
    whitebit.chain = (net) => createChain(net, { env });
    const sentToWhitebit = await prepareAndSend(whitebit, { amount: '10', network: 'arbitrum' });
    assert.equal(sentToWhitebit.sent.status, 'pending', JSON.stringify(sentToWhitebit.sent));
    const whitebitPaid = await pay(HOT_WALLET, 10_000_000n);
    whitebitHistory[0].status = 3;
    whitebitHistory[0].transactionHash = whitebitPaid;
    const whitebitArrived = await whitebit.status(sentToWhitebit.planned.withdrawalId);
    assert.equal(whitebitArrived.status, 'arrived', JSON.stringify(whitebitArrived));
    assert.equal(whitebitArrived.arrivedAmount, '10');
    assert.equal(whitebitArrived.exchangeFee, '1');
    assert.equal(whitebitArrived.txHash, whitebitPaid);
  },
);
