// The hot-wallet signer: a separate OS process. It is the only process that ever holds the key.
//
// Protocol (line-delimited JSON):
//   stdin line 1   {"token": "<Doppler Service Token>"}
//   stdout line 1  {"t":"ready","address":"0x…"} or {"t":"error","code":"…","message":"…"} (then exit 1)
//   requests       {"id":1,"op":"address"}
//                  {"id":2,"op":"signTransfer","chainId":56,"token":"0x…","to":"0x…","amountUnits":"…",
//                   "nonce":0,"gas":"…", "gasPrice":"…" | "maxFeePerGas":"…","maxPriorityFeePerGas":"…"}
//   answers        {"id":…,"ok":true,…} or {"id":…,"ok":false,"code":"…","message":"…"}
//
// It fetches only HOT_WALLET_PRIVATE_KEY and, if present, HOT_WALLET_EVM_ADDRESS from Doppler, builds the ERC-20
// transfer(to, amount) calldata itself and signs only for a configured network's chain id and USDT
// contract. When HOT_WALLET_EVM_ADDRESS is present in the config (an empty or whitespace-only value,
// or a value that is not a string, included) and is not the address derived from the key (compared case-insensitively), it signs
// nothing: every signTransfer answers WALLET_ADDRESS_MISMATCH. Only a config that omits the name
// signs without the check. Nothing
// it writes (stdout or stderr) ever contains the key: every message is a fixed text chosen here,
// never the text of a caught error, and HOT_WALLET_EVM_ADDRESS is repeated only when it is an address.

import readline from 'node:readline';
import { encodeFunctionData, erc20Abi, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { checkRecipient } from '../address.mjs';
import { DopplerClient } from '../credentials/doppler.mjs';
import { WALLET_ADDRESS_SECRET, WALLET_KEY_SECRET } from '../credentials/exchanges.mjs';
import { networkByChainId } from '../networks.mjs';

const HEX_KEY = /^(?:0x)?([0-9a-fA-F]{64})$/;
const UINT = /^(?:0|[1-9]\d{0,77})$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const KNOWN_DOPPLER_CODES = new Set([
  'TOKEN_REJECTED',
  'TOKEN_DROPPED',
  'MISSING_SECRETS',
  'DOPPLER_UNAVAILABLE',
  'DOPPLER_TIMEOUT',
  'DOPPLER_RATE_LIMITED',
  'DOPPLER_BAD_RESPONSE',
  'DOPPLER_UNEXPECTED_SECRETS',
  'DOPPLER_API_REFUSED',
]);
const DOPPLER_MESSAGES = Object.freeze({
  TOKEN_REJECTED: 'Doppler rejected the service token',
  MISSING_SECRETS: `${WALLET_KEY_SECRET} is missing or empty in the Doppler config`,
  DOPPLER_TIMEOUT: 'Doppler did not answer in time',
  DOPPLER_RATE_LIMITED: 'Doppler rate limit',
});

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function die(code, message) {
  write({ t: 'error', code, message });
  process.exitCode = 1;
  setImmediate(() => process.exit(1));
}

// Never let Node print an error (its message or stack could carry anything) on the way out.
process.on('uncaughtException', () => {
  process.stderr.write('fundkit-signer: internal error\n');
  process.exit(70);
});
process.on('unhandledRejection', () => {
  process.stderr.write('fundkit-signer: internal error\n');
  process.exit(70);
});

class Refusal extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function uint(value, name) {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== 'string' || !UINT.test(text)) {
    throw new Refusal('BAD_REQUEST', `${name} is not an unsigned integer`);
  }
  return BigInt(text);
}

/** The account for the key, or null; never throws an error that carries the key. */
function accountFrom(raw) {
  const match = typeof raw === 'string' ? HEX_KEY.exec(raw) : null;
  if (!match) return null;
  try {
    return privateKeyToAccount(`0x${match[1].toLowerCase()}`);
  } catch {
    return null;
  }
}

/**
 * The refusal every signTransfer gets when HOT_WALLET_EVM_ADDRESS is present (`configured` is a string,
 * possibly empty) and is not `account`'s address, or null when the config omits it (undefined).
 * The configured value is named only when it has the form of an address (it could hold anything,
 * the key included).
 */
function addressMismatch(account, configured) {
  if (configured === undefined) return null;
  const isAddress = EVM_ADDRESS.test(configured);
  if (isAddress && configured.toLowerCase() === account.address.toLowerCase()) return null;
  return new Refusal(
    'WALLET_ADDRESS_MISMATCH',
    (isAddress
      ? `${WALLET_ADDRESS_SECRET} in Doppler is ${configured}, but ${WALLET_KEY_SECRET} is the key of ${account.address}`
      : `${WALLET_ADDRESS_SECRET} in Doppler is not a 0x address, so it cannot be checked against ${account.address}, ` +
        `the address of ${WALLET_KEY_SECRET}`) +
      '; the signer signs nothing until the two agree in the Doppler config',
  );
}

async function signTransfer(account, request) {
  const network = networkByChainId(request.chainId);
  if (!network) {
    throw new Refusal(
      'CHAIN_NOT_CONFIGURED',
      `chain id ${JSON.stringify(request.chainId)} is not a configured network`,
    );
  }
  if (typeof request.token !== 'string' || request.token.toLowerCase() !== network.usdt.toLowerCase()) {
    throw new Refusal(
      'TOKEN_NOT_CONFIGURED',
      `the token is not the configured USDT contract on ${network.label}`,
    );
  }
  let to;
  try {
    to = checkRecipient(request.to, network);
  } catch (error) {
    throw new Refusal(error.code ?? 'ADDRESS_INVALID', 'the recipient is not a usable EVM address');
  }
  const amount = uint(request.amountUnits, 'amountUnits');
  if (amount <= 0n) throw new Refusal('BAD_REQUEST', 'amountUnits must be positive');
  const nonce = uint(request.nonce, 'nonce');
  if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) throw new Refusal('BAD_REQUEST', 'nonce is too large');
  const gas = uint(request.gas, 'gas');
  const fees =
    request.gasPrice !== undefined
      ? { type: 'legacy', gasPrice: uint(request.gasPrice, 'gasPrice') }
      : {
          type: 'eip1559',
          maxFeePerGas: uint(request.maxFeePerGas, 'maxFeePerGas'),
          maxPriorityFeePerGas: uint(request.maxPriorityFeePerGas, 'maxPriorityFeePerGas'),
        };
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] });
  let raw;
  try {
    raw = await account.signTransaction({
      chainId: network.chainId,
      to: network.usdt,
      value: 0n,
      data,
      nonce: Number(nonce),
      gas,
      ...fees,
    });
  } catch {
    throw new Refusal('SIGN_FAILED', 'the transaction could not be signed');
  }
  return { raw, hash: keccak256(raw), from: account.address };
}

async function main() {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  const first = await iterator.next();
  let token = null;
  try {
    token = JSON.parse(first.value ?? 'null')?.token ?? null;
  } catch {
    token = null;
  }
  if (typeof token !== 'string' || token.length === 0) return die('BAD_REQUEST', 'no Doppler token on stdin');

  let account = null;
  let configuredAddress;
  const doppler = new DopplerClient(token, { env: process.env });
  token = null;
  try {
    const values = await doppler.fetchSecrets([WALLET_KEY_SECRET], { optional: [WALLET_ADDRESS_SECRET] });
    account = accountFrom(values.get(WALLET_KEY_SECRET));
    configuredAddress = values.get(WALLET_ADDRESS_SECRET)?.trim();
    values.clear();
  } catch (error) {
    const code = KNOWN_DOPPLER_CODES.has(error?.code) ? error.code : 'DOPPLER_ERROR';
    return die(code, DOPPLER_MESSAGES[code] ?? `Doppler read failed (${code})`);
  } finally {
    doppler.drop();
  }
  if (!account) {
    return die('KEY_MALFORMED', `${WALLET_KEY_SECRET} in Doppler is not a valid 32-byte hex private key`);
  }
  const mismatch = addressMismatch(account, configuredAddress);
  configuredAddress = undefined;
  write({ t: 'ready', address: account.address });

  for await (const line of { [Symbol.asyncIterator]: () => iterator }) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      write({ id: null, ok: false, code: 'BAD_REQUEST', message: 'not JSON' });
      continue;
    }
    const id = typeof request?.id === 'number' ? request.id : null;
    try {
      if (request?.op === 'address') write({ id, ok: true, address: account.address });
      else if (request?.op === 'signTransfer') {
        if (mismatch) throw mismatch;
        write({ id, ok: true, ...(await signTransfer(account, request)) });
      } else write({ id, ok: false, code: 'BAD_REQUEST', message: 'unknown operation' });
    } catch (error) {
      const refusal = error instanceof Refusal ? error : new Refusal('SIGN_FAILED', 'the request failed');
      write({ id, ok: false, code: refusal.code, message: refusal.message });
    }
  }
  return null;
}

main();
