// A local anvil chain for integration tests, with the mock USDT placed at the real USDT address of
// the network, so fundkit's network table is used unchanged.
//
// anvil comes from Foundry 1.10.1. The helper finds it through ANVIL_BIN or PATH; when it is
// missing, the test FAILS (never skips) with the install hint.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createTestClient, createWalletClient, http, publicActions, walletActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const FOUNDRY_VERSION = '1.10.1';
export const INSTALL_HINT =
  `anvil (Foundry ${FOUNDRY_VERSION}) is required for the integration tests and was not found on PATH ` +
  'or in ANVIL_BIN. Install it with: curl -L https://foundry.paradigm.xyz | bash && ' +
  `~/.foundry/bin/foundryup --install ${FOUNDRY_VERSION}; then add ~/.foundry/bin to PATH or set ANVIL_BIN.`;

const ARTIFACT = JSON.parse(fs.readFileSync(new URL('./fixtures/MockUSDT.json', import.meta.url), 'utf8'));
/** anvil's default account 1 deploys and mints; account 0 is the hot wallet in tests. */
const DEPLOYER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

export function findAnvil(env = process.env) {
  if (env.ANVIL_BIN) {
    if (fs.existsSync(env.ANVIL_BIN)) return env.ANVIL_BIN;
    throw new Error(`ANVIL_BIN=${env.ANVIL_BIN} does not exist. ${INSTALL_HINT}`);
  }
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, 'anvil');
    if (dir && fs.existsSync(candidate)) return candidate;
  }
  throw new Error(INSTALL_HINT);
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Start anvil with `chainId`; resolves to {url, client, stop}. */
export async function startAnvil({ chainId }) {
  const bin = findAnvil();
  const port = await freePort();
  const child = spawn(bin, ['--port', String(port), '--chain-id', String(chainId), '--silent'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const url = `http://127.0.0.1:${port}`;
  const client = createTestClient({ mode: 'anvil', transport: http(url, { retryCount: 0 }) })
    .extend(publicActions)
    .extend(walletActions);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      if ((await client.getChainId()) === chainId) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline || child.exitCode !== null) {
      child.kill();
      throw new Error(`anvil did not start on ${url}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return {
    url,
    client,
    chainId,
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill();
      }),
  };
}

/** Put a MockUSDT with `decimals` at `network.usdt` on this anvil. Returns {mint, balanceOf}. */
export async function installUsdt(anvil, network, { decimals = network.decimals } = {}) {
  const deployer = privateKeyToAccount(DEPLOYER_KEY);
  const chain = {
    id: anvil.chainId,
    name: 'anvil',
    nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 },
    rpcUrls: { default: { http: [anvil.url] } },
  };
  const wallet = createWalletClient({
    account: deployer,
    chain,
    transport: http(anvil.url, { retryCount: 0 }),
  });
  const deployHash = await wallet.deployContract({
    abi: ARTIFACT.abi,
    bytecode: ARTIFACT.bytecode,
    args: [decimals],
  });
  const { contractAddress } = await anvil.client.waitForTransactionReceipt({ hash: deployHash });
  const code = await anvil.client.getCode({ address: contractAddress });
  await anvil.client.setCode({ address: network.usdt, bytecode: code });
  return {
    abi: ARTIFACT.abi,
    async mint(to, amount) {
      const hash = await wallet.writeContract({
        address: network.usdt,
        abi: ARTIFACT.abi,
        functionName: 'mint',
        args: [to, amount],
      });
      await anvil.client.waitForTransactionReceipt({ hash });
    },
    balanceOf(owner) {
      return anvil.client.readContract({
        address: network.usdt,
        abi: ARTIFACT.abi,
        functionName: 'balanceOf',
        args: [owner],
      });
    },
    /** Every Transfer event of the token, oldest first. */
    async transfers() {
      return anvil.client.getContractEvents({
        address: network.usdt,
        abi: ARTIFACT.abi,
        eventName: 'Transfer',
        fromBlock: 0n,
      });
    },
  };
}

const artifact = (name) =>
  JSON.parse(
    fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', `${name}.json`),
      'utf8',
    ),
  );

/** Deploy `name` (a committed artifact in tests/fixtures) and copy its runtime code onto `address`. */
async function installAt(anvil, name, address) {
  const compiled = artifact(name);
  const deployer = privateKeyToAccount(DEPLOYER_KEY);
  const chain = {
    id: anvil.chainId,
    name: 'anvil',
    nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 },
    rpcUrls: { default: { http: [anvil.url] } },
  };
  const wallet = createWalletClient({
    account: deployer,
    chain,
    transport: http(anvil.url, { retryCount: 0 }),
  });
  const hash = await wallet.deployContract({ abi: compiled.abi, bytecode: compiled.bytecode });
  const { contractAddress } = await anvil.client.waitForTransactionReceipt({ hash });
  await anvil.client.setCode({ address, bytecode: await anvil.client.getCode({ address: contractAddress }) });
  const write = async (functionName, args) => {
    const sent = await wallet.writeContract({ address, abi: compiled.abi, functionName, args });
    await anvil.client.waitForTransactionReceipt({ hash: sent });
  };
  const read = (functionName, args = []) =>
    anvil.client.readContract({ address, abi: compiled.abi, functionName, args });
  return { abi: compiled.abi, write, read };
}

/**
 * Spec "Hyperliquid and Aster in fundkit" v2, criterion 7: the USDC stand-in (EIP-3009 receiveWithAuthorization with
 * the USDC domain) at the real Arbitrum One USDC address, and the CctpExtension stand-in at its real address.
 * Returns {usdc: {mint, balanceOf, transfers}, cctp: {setFailing, deposits}}.
 */
export async function installCctp(anvil) {
  const USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
  const EXTENSION = '0xA95d9c1F655341597C94393fDdc30cf3c08E4fcE';
  const usdc = await installAt(anvil, 'MockUSDC', USDC);
  const cctp = await installAt(anvil, 'MockCctpExtension', EXTENSION);
  return {
    usdc: {
      mint: (to, amount) => usdc.write('mint', [to, amount]),
      balanceOf: (owner) => usdc.read('balanceOf', [owner]),
      transfers: () =>
        anvil.client.getContractEvents({
          address: USDC,
          abi: usdc.abi,
          eventName: 'Transfer',
          fromBlock: 0n,
        }),
    },
    cctp: {
      setFailing: (value) => cctp.write('setFailing', [value]),
      deposits: () =>
        anvil.client.getContractEvents({
          address: EXTENSION,
          abi: cctp.abi,
          eventName: 'BatchDepositForBurn',
          fromBlock: 0n,
        }),
    },
  };
}
