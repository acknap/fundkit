import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORKS, NETWORK_ORDER, normalizeNetwork, rpcUrl, networkByChainId } from '../src/networks.mjs';

test('network table holds exactly the planned values, in order bsc, arbitrum', () => {
  assert.deepEqual(NETWORK_ORDER, ['bsc', 'arbitrum']);
  assert.deepEqual(Object.keys(NETWORKS), ['bsc', 'arbitrum']);
  const bsc = NETWORKS.bsc;
  assert.equal(bsc.chainId, 56);
  assert.equal(bsc.usdt, '0x55d398326f99059fF775485246999027B3197955');
  assert.equal(bsc.decimals, 18);
  assert.equal(bsc.explorer, 'https://bscscan.com/tx/');
  assert.equal(bsc.ids.binance, 'BSC');
  assert.equal(bsc.ids.bybit, 'BSC');
  assert.equal(bsc.defaultRpc, 'https://bsc-dataseed.bnbchain.org');
  const arb = NETWORKS.arbitrum;
  assert.equal(arb.chainId, 42161);
  assert.equal(arb.usdt, '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9');
  assert.equal(arb.decimals, 6);
  assert.equal(arb.explorer, 'https://arbiscan.io/tx/');
  assert.equal(arb.ids.binance, 'ARBITRUM');
  assert.equal(arb.ids.bybit, 'ARBI');
  assert.equal(arb.defaultRpc, 'https://arb1.arbitrum.io/rpc');
  assert.ok(Object.isFrozen(NETWORKS) && Object.isFrozen(bsc) && Object.isFrozen(arb));
});

test('network names a user may give', () => {
  for (const name of ['bsc', 'BSC', 'BEP20', 'bnb smart chain', ' bnb chain ']) {
    assert.equal(normalizeNetwork(name), 'bsc', name);
  }
  for (const name of ['arbitrum', 'Arbitrum One', 'ARB', 'arbi', 'arbitrum-one']) {
    assert.equal(normalizeNetwork(name), 'arbitrum', name);
  }
  for (const name of ['tron', 'ethereum', '', null, undefined, 56]) {
    assert.equal(normalizeNetwork(name), null, String(name));
  }
});

test('RPC URL: default, or the per-chain environment override', () => {
  assert.equal(rpcUrl(NETWORKS.bsc, {}), 'https://bsc-dataseed.bnbchain.org');
  assert.equal(rpcUrl(NETWORKS.arbitrum, {}), 'https://arb1.arbitrum.io/rpc');
  assert.equal(rpcUrl(NETWORKS.bsc, { FUNDKIT_RPC_BSC: 'http://127.0.0.1:8545' }), 'http://127.0.0.1:8545');
  assert.equal(
    rpcUrl(NETWORKS.arbitrum, { FUNDKIT_RPC_ARBITRUM: 'http://127.0.0.1:9545' }),
    'http://127.0.0.1:9545',
  );
});

test('lookup by chain id', () => {
  assert.equal(networkByChainId(56), NETWORKS.bsc);
  assert.equal(networkByChainId(42161), NETWORKS.arbitrum);
  assert.equal(networkByChainId(1), null);
});
