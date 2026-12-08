// Starts the signer child process and talks to it. The MCP process hands the child the Doppler
// token over stdin; it never sees the hot-wallet key, only the address and signed transactions.

import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { codedError } from '../errors.mjs';

const CHILD = fileURLToPath(new URL('./child.mjs', import.meta.url));
const READY_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** The only variables of this process's environment the child inherits (no secrets). */
const PASSED_ENV = [
  'PATH',
  'HOME',
  'FUNDKIT_DOPPLER_API',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
];

function childEnv(env) {
  return Object.fromEntries(
    PASSED_ENV.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]),
  );
}

const text = (value) => (typeof value === 'bigint' ? value.toString() : value);

/**
 * Start the signer with `token`. Resolves to {address, signTransfer, close, onExit} once the child
 * has loaded the key, or rejects with the child's coded reason (never a secret).
 */
export function startSigner(token, { env = process.env, log = () => {} } = {}) {
  const child = spawn(process.execPath, [CHILD], {
    env: childEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  const exitHandlers = [];
  let nextId = 1;
  let exited = false;
  let ready;

  readline.createInterface({ input: child.stderr }).on('line', (line) => log(`signer: ${line}`));
  const lines = readline.createInterface({ input: child.stdout });

  const started = new Promise((resolve, reject) => {
    ready = { resolve, reject };
  });
  const timer = setTimeout(() => {
    ready.reject(codedError('SIGNER_TIMEOUT', 'the signer did not start in time'));
    child.kill();
  }, READY_TIMEOUT_MS);
  timer.unref();

  lines.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log('signer: unreadable line ignored');
      return;
    }
    if (message.t === 'ready') {
      clearTimeout(timer);
      ready.resolve(message.address);
    } else if (message.t === 'error') {
      clearTimeout(timer);
      ready.reject(codedError(message.code ?? 'SIGNER_FAILED', message.message ?? 'the signer failed'));
    } else if (pending.has(message.id)) {
      const { resolve, reject, timeout } = pending.get(message.id);
      clearTimeout(timeout);
      pending.delete(message.id);
      if (message.ok) resolve(message);
      else reject(codedError(message.code ?? 'SIGNER_FAILED', message.message ?? 'the signer refused'));
    }
  });

  child.on('exit', (code) => {
    exited = true;
    clearTimeout(timer);
    ready.reject(codedError('SIGNER_EXITED', `the signer exited (${code ?? 'signal'})`));
    for (const { reject, timeout } of pending.values()) {
      clearTimeout(timeout);
      reject(codedError('SIGNER_EXITED', 'the signer exited before answering'));
    }
    pending.clear();
    for (const handler of exitHandlers) handler(code);
  });
  child.stdin.on('error', () => {});
  child.stdin.write(`${JSON.stringify({ token })}\n`);

  function request(body) {
    if (exited) return Promise.reject(codedError('SIGNER_EXITED', 'the signer is not running'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(codedError('SIGNER_TIMEOUT', 'the signer did not answer in time'));
      }, REQUEST_TIMEOUT_MS);
      timeout.unref();
      pending.set(id, { resolve, reject, timeout });
      child.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
    });
  }

  return started.then((address) => ({
    address,
    /** Sign an ERC-20 transfer; amounts and fees are BigInt. Resolves to {raw, hash, from}. */
    async signTransfer({
      chainId,
      token: tokenAddress,
      to,
      amountUnits,
      nonce,
      gas,
      gasPrice,
      maxFeePerGas,
      maxPriorityFeePerGas,
    }) {
      const fees =
        gasPrice !== undefined
          ? { gasPrice: text(gasPrice) }
          : { maxFeePerGas: text(maxFeePerGas), maxPriorityFeePerGas: text(maxPriorityFeePerGas) };
      const answer = await request({
        op: 'signTransfer',
        chainId,
        token: tokenAddress,
        to,
        amountUnits: text(amountUnits),
        nonce,
        gas: text(gas),
        ...fees,
      });
      return { raw: answer.raw, hash: answer.hash, from: answer.from };
    },
    onExit(handler) {
      exitHandlers.push(handler);
    },
    async close() {
      if (exited) return;
      const done = new Promise((resolve) => child.once('exit', resolve));
      child.stdin.end();
      const kill = setTimeout(() => child.kill(), 2000);
      kill.unref();
      await done;
      clearTimeout(kill);
    },
  }));
}
