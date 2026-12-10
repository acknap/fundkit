# Development

```sh
npm ci
npm test          # node --test, all tests; the integration tests need anvil
npx eslint .
npx prettier --check .
```

The integration tests run against a local [anvil](https://getfoundry.sh/) chain from **Foundry 1.10.1**
(`anvil` on `PATH`, or `ANVIL_BIN`); without it they fail with the install hint:

```sh
curl -L https://foundry.paradigm.xyz | bash
~/.foundry/bin/foundryup --install 1.10.1
export PATH="$HOME/.foundry/bin:$PATH"
```

The mock USDT (`tests/fixtures/MockUSDT.sol`) and its compiled artifact (`tests/fixtures/MockUSDT.json`, solc
0.8.30 via forge 1.10.1) are committed; tests do not compile. They copy its runtime code onto the real USDT
address of the local chain, so the network table is used unchanged. No test contacts a real exchange, Doppler
or a public RPC.

The slice-2 venue tests (`tests/venue-<exchange>.test.mjs`) run the real pinned ccxt client with its HTTP
transport answered locally (`tests/wired.mjs`), from the documented response shapes.

Pinned dependencies: `ccxt` 4.5.95, `@modelcontextprotocol/sdk` 1.32.2, `zod` 3.25.76, `viem` 2.58.8.
An npm `overrides` entry pins `ws` (used by ccxt and viem, which lock 8.21.0) to 8.23.1 for advisory
GHSA-37g9-w4hg-h9qr.
