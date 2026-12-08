// Spec v5, decision 2: ccxt is pinned to 4.5.95. The adapters' unified deposit-address reads go
// through the real pinned ccxt client (its own request building, parsing and network-code mapping);
// only the HTTP transport is replaced by local answers. No request leaves the process.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { NETWORKS } from '../src/networks.mjs';
import { ccxtClient, createVenue } from '../src/venues/index.mjs';

const ADDRESS = '0x1111111111111111111111111111111111111111';

/** Raw response texts by URL path for one network's address read. */
function binanceBodies() {
  return {
    '/api/v3/exchangeInfo': JSON.stringify({ timezone: 'UTC', serverTime: 1, symbols: [] }),
    '/sapi/v1/capital/config/getall': JSON.stringify([
      {
        coin: 'USDT',
        name: 'TetherUS',
        depositAllEnable: true,
        withdrawAllEnable: true,
        trading: true,
        networkList: Object.values(NETWORKS).map((n) => ({
          network: n.ids.binance,
          coin: 'USDT',
          name: n.label,
          contractAddress: n.usdt,
          depositEnable: true,
          withdrawEnable: true,
          withdrawTag: false,
          busy: false,
        })),
      },
    ]),
    '/sapi/v1/capital/deposit/address': JSON.stringify({ address: ADDRESS, coin: 'USDT', tag: '', url: '' }),
    '/sapi/v1/capital/deposit/address/list': JSON.stringify([
      { coin: 'ETH', address: ADDRESS, tag: '', isDefault: 1 },
    ]),
  };
}

function bybitBodies(network) {
  const ok = (result) => JSON.stringify({ retCode: 0, retMsg: 'OK', result, retExtInfo: {}, time: 1 });
  const chainRow = {
    chainType: network.ids.bybit,
    addressDeposit: ADDRESS,
    tagDeposit: '',
    chain: network.ids.bybit,
  };
  return {
    '/v5/market/instruments-info': ok({ category: 'spot', list: [], nextPageCursor: '' }),
    '/v5/asset/coin/query-info': ok({
      rows: [
        {
          name: 'USDT',
          coin: 'USDT',
          remainAmount: '1',
          chains: Object.values(NETWORKS).map((n) => ({
            chain: n.ids.bybit,
            chainType: n.ids.bybit,
            contractAddress: n.usdt,
            chainDeposit: '1',
            chainWithdraw: '1',
            confirmation: '1',
            depositMin: '0',
            minAccuracy: String(n.decimals),
          })),
        },
      ],
    }),
    '/v5/asset/deposit/query-address': ok({ coin: 'USDT', chains: [chainRow] }),
  };
}

/**
 * A real ccxt client from fundkit's factory whose transport answers from `bodies`; a request that
 * names a network other than `networkId` (Binance `network`, Bybit `chainType`) fails.
 */
async function wired(exchange, bodies, networkId, requests) {
  const client = await ccxtClient(exchange, { apiKey: 'k'.repeat(16), secret: 's'.repeat(16) });
  client.fetchImplementation = async (url) => {
    const parsed = new URL(url);
    requests.push(parsed.pathname);
    const network = parsed.searchParams.get('network') ?? parsed.searchParams.get('chainType');
    if (network !== null && network !== networkId) {
      throw new Error(`request for network ${network}, expected ${networkId}`);
    }
    const text = bodies[parsed.pathname];
    if (text === undefined) throw new Error(`unexpected request ${parsed.pathname}`);
    return new Response(text, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return client;
}

for (const [exchange, bodiesOf] of [
  ['binance', binanceBodies],
  ['bybit', bybitBodies],
]) {
  for (const network of Object.values(NETWORKS)) {
    test(`ccxt 4.5.95: ${exchange} depositAddress on ${network.key} through the real client (unified network code ${network.ccxtCode} -> ${network.ids[exchange]})`, async () => {
      const requests = [];
      const client = await wired(exchange, bodiesOf(network), network.ids[exchange], requests);
      const read = await createVenue(exchange, client).depositAddress(network);
      assert.equal(read.address, ADDRESS, requests.join(' '));
      assert.equal(read.memo, null);
      assert.equal(client.networkIdToCode(network.ids[exchange], 'USDT'), network.ccxtCode);
      assert.equal(client.networkCodeToId(network.ccxtCode, 'USDT'), network.ids[exchange]);
    });
  }
}
