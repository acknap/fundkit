// The wallet signer: a separate OS process. It is the only process that ever holds a wallet key: the hot-wallet key
// and, when the Doppler config has them, the exchange-wallet keys of Hyperliquid and Aster and the Aster API wallet
// key (spec "Hyperliquid and Aster in fundkit" v3, decisions 2, 4 and 5).
//
// Protocol (line-delimited JSON):
//   stdin line 1   {"token": "<Doppler Service Token>"}
//   stdout line 1  {"t":"ready","address":"0x…","wallets":{"hyperliquid":{"address":"0x…"} | {"problem":{code,
//                  message}}, "aster": …, "asterApi": …}} (a wallet without its key is absent), or
//                  {"t":"error","code":"…","message":"…"} (then exit 1)
//   requests       {"id":1,"op":"address"}
//                  {"id":2,"op":"signTransfer","wallet":"hot"|"aster","chainId":56,"token":"0x…","to":"0x…",
//                   "amountUnits":"…","nonce":0,"gas":"…", "gasPrice":"…" | "maxFeePerGas":"…","maxPriorityFeePerGas":"…"}
//                  {"id":3,"op":"signCctpDeposit","chainId":42161,"amountUnits":"…","maxFeeUnits":"…","nonce":0,"gas":"…",…fees}
//                  {"id":4,"op":"signHyperliquidWithdraw","amount":"4","time":1797000000000,"destination":"0x…"}
//                  {"id":5,"op":"signAsterRequest","method":"GET","path":"/fapi/v3/balance","params":{}}
//                  {"id":6,"op":"signAsterWithdraw","chainId":56,"amount":"10","fee":"0.5"}
//   answers        {"id":…,"ok":true,…} or {"id":…,"ok":false,"code":"…","message":"…"}
//
// What each key signs (decision 5), and nothing else:
// - the hot-wallet key (HOT_WALLET_PRIVATE_KEY): an ERC-20 transfer of the configured USDT contract of a network to an
//   exchange deposit address (as before) or the Aster wallet; and the Hyperliquid CCTP deposit on Arbitrum One, whose
//   every field the signer builds itself from the amount, the maximum fee (at most 1 USDC, below the amount) and the
//   nonce, gas and fees: the USDC ReceiveWithAuthorization and the call to CctpExtension, with the Hyperliquid wallet
//   (derived here from its own key) as the HyperCore recipient (src/cctp.mjs).
// - the Hyperliquid wallet key: the withdraw3 action on Mainnet to the hot-wallet address only; no transfer.
// - the Aster wallet key: an ERC-20 USDT transfer to the Aster vault of the network or to the hot wallet; the
//   withdrawal userSignature (USDT, chain 56 or 42161, destination the Aster wallet); no Aster V3 request (Aster accepts
//   one only from an API wallet that the account approved).
// - the Aster API wallet key: the Aster request signature for the requests of src/aster.mjs SIGNED_REQUESTS only.
//
// When a wallet's address secret (HOT_WALLET_EVM_ADDRESS, <EXCHANGE>_WALLET_EVM_ADDRESS) is present in the config (an
// empty or whitespace-only value, or a value that is not a string, included) and is not the address derived from that
// wallet's key (compared case-insensitively), it signs nothing with that wallet: WALLET_ADDRESS_MISMATCH. An exchange
// wallet whose key is malformed, or whose address is the hot wallet's or another exchange wallet's, signs nothing
// either. Nothing it writes (stdout or stderr) ever contains a key: every message is a fixed text chosen here, never the
// text of a caught error, and an address secret is repeated only when it is an address.

import crypto from 'node:crypto';
import readline from 'node:readline';
import { encodeFunctionData, erc20Abi, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { checkRecipient } from '../address.mjs';
import { ASTER_VAULTS, queryString, REQUEST_DOMAIN, REQUEST_TYPES, SIGNED_REQUESTS } from '../aster.mjs';
import * as aster from '../aster.mjs';
import {
  addressWord,
  ARBITRUM_CHAIN_ID,
  AUTH_VALIDITY_SECONDS,
  CCTP_EXTENSION,
  CCTP_FORWARDER,
  DEX_PERPS,
  encodeDepositCall,
  FAST_FINALITY,
  forwardHookData,
  HYPEREVM_DOMAIN,
  MAX_FEE_LIMIT_UNITS,
  RECEIVE_TYPES,
  usdcDomain,
} from '../cctp.mjs';
import { DopplerClient } from '../credentials/doppler.mjs';
import { WALLET_ADDRESS_SECRET, WALLET_KEY_SECRET, WALLET_SECRETS } from '../credentials/exchanges.mjs';
import * as hyperliquid from '../hyperliquid.mjs';
import { networkByChainId } from '../networks.mjs';

const HEX_KEY = /^(?:0x)?([0-9a-fA-F]{64})$/;
const UINT = /^(?:0|[1-9]\d{0,77})$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DECIMAL = /^(?:0|[1-9]\d{0,30})(?:\.\d{1,18})?$/;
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
/** The exchange wallets, in the order they are checked against each other. */
const EXCHANGE_WALLETS = ['hyperliquid', 'aster', 'asterApi'];
const WALLET_LABELS = Object.freeze({
  hot: 'the hot wallet',
  hyperliquid: 'the Hyperliquid wallet',
  aster: 'the Aster wallet',
  asterApi: 'the Aster API wallet',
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

function decimal(value, name) {
  if (typeof value !== 'string' || !DECIMAL.test(value) || /^0(?:\.0+)?$/.test(value)) {
    throw new Refusal('BAD_REQUEST', `${name} is not a positive decimal string`);
  }
  return value;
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
 * The refusal every operation of a wallet gets when its address secret is present (`configured` is a string,
 * possibly empty) and is not `account`'s address, or null when the config omits it (undefined). The configured value
 * is named only when it has the form of an address (it could hold anything, the key included).
 */
function addressMismatch(account, configured, names) {
  if (configured === undefined) return null;
  const isAddress = EVM_ADDRESS.test(configured);
  if (isAddress && configured.toLowerCase() === account.address.toLowerCase()) return null;
  return new Refusal(
    'WALLET_ADDRESS_MISMATCH',
    (isAddress
      ? `${names.address} in Doppler is ${configured}, but ${names.key} is the key of ${account.address}`
      : `${names.address} in Doppler is not a 0x address, so it cannot be checked against ${account.address}, ` +
        `the address of ${names.key}`) +
      '; the signer signs nothing with this wallet until the two agree in the Doppler config',
  );
}

/** The wallets the signer holds: {hot, hyperliquid?, aster?, asterApi?}, each {account, problem (Refusal|null)}. */
const wallets = {};

/** The wallet `id` when it may sign; otherwise its refusal (missing, malformed, mismatched, not separate). */
function usable(id) {
  const wallet = wallets[id];
  if (!wallet) {
    const names = WALLET_SECRETS[id];
    throw new Refusal(
      'WALLET_NOT_CONFIGURED',
      `${WALLET_LABELS[id]} is not configured: ${names?.key ?? WALLET_KEY_SECRET} is not in the Doppler config`,
    );
  }
  if (wallet.problem) throw wallet.problem;
  return wallet.account;
}

/** The fee fields of a transaction request. */
function feesOf(request) {
  return request.gasPrice !== undefined
    ? { type: 'legacy', gasPrice: uint(request.gasPrice, 'gasPrice') }
    : {
        type: 'eip1559',
        maxFeePerGas: uint(request.maxFeePerGas, 'maxFeePerGas'),
        maxPriorityFeePerGas: uint(request.maxPriorityFeePerGas, 'maxPriorityFeePerGas'),
      };
}

function nonceOf(request) {
  const nonce = uint(request.nonce, 'nonce');
  if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) throw new Refusal('BAD_REQUEST', 'nonce is too large');
  return Number(nonce);
}

async function signed(account, transaction) {
  let raw;
  try {
    raw = await account.signTransaction(transaction);
  } catch {
    throw new Refusal('SIGN_FAILED', 'the transaction could not be signed');
  }
  return { raw, hash: keccak256(raw), from: account.address };
}

/**
 * Decision 5 (a): an ERC-20 transfer of the network's configured USDT contract. The hot wallet pays any usable
 * recipient (an exchange deposit address, as before, or the Aster wallet); the Aster wallet pays only the Aster vault
 * of the network or the hot wallet; the Hyperliquid wallet signs no transfer.
 */
async function signTransfer(request) {
  const id = request.wallet ?? 'hot';
  if (id === 'hyperliquid' || id === 'asterApi') {
    throw new Refusal('WALLET_TRANSFER_REFUSED', `${WALLET_LABELS[id]} signs no transfer`);
  }
  if (id !== 'hot' && id !== 'aster') throw new Refusal('BAD_REQUEST', 'unknown wallet');
  const account = usable(id);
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
  if (id === 'aster') {
    const hot = usable('hot').address;
    const vault = ASTER_VAULTS[network.chainId];
    if (to.toLowerCase() !== vault.toLowerCase() && to.toLowerCase() !== hot.toLowerCase()) {
      throw new Refusal(
        'RECIPIENT_REFUSED',
        `the Aster wallet pays only the Aster vault on ${network.label} (${vault}) or the hot wallet`,
      );
    }
  }
  const amount = uint(request.amountUnits, 'amountUnits');
  if (amount <= 0n) throw new Refusal('BAD_REQUEST', 'amountUnits must be positive');
  const nonce = nonceOf(request);
  const gas = uint(request.gas, 'gas');
  const fees = feesOf(request);
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] });
  return signed(account, {
    chainId: network.chainId,
    to: network.usdt,
    value: 0n,
    data,
    nonce,
    gas,
    ...fees,
  });
}

/**
 * Decisions 5 (e) and 18 (a) to (c): the Hyperliquid top-up as one transaction from the hot wallet to CctpExtension.
 * Only the amount, the maximum fee and the transaction's nonce, gas and fees come from the request.
 */
async function signCctpDeposit(request) {
  const account = usable('hot');
  const recipient = usable('hyperliquid').address;
  if (request.chainId !== ARBITRUM_CHAIN_ID) {
    throw new Refusal(
      'CHAIN_NOT_CONFIGURED',
      'the CCTP deposit is signed on Arbitrum One (chain 42161) only',
    );
  }
  const amount = uint(request.amountUnits, 'amountUnits');
  const maxFee = uint(request.maxFeeUnits, 'maxFeeUnits');
  if (maxFee > MAX_FEE_LIMIT_UNITS) {
    throw new Refusal('CCTP_FEE_TOO_HIGH', 'the maximum fee is above 1 USDC');
  }
  if (amount <= maxFee) {
    throw new Refusal('CCTP_AMOUNT_NOT_ABOVE_FEE', 'the amount does not exceed the maximum fee');
  }
  const nonce = nonceOf(request);
  const gas = uint(request.gas, 'gas');
  const fees = feesOf(request);
  const authNonce = `0x${crypto.randomBytes(32).toString('hex')}`;
  const validBefore = BigInt(Math.floor(Date.now() / 1000) + AUTH_VALIDITY_SECONDS);
  let signature;
  try {
    signature = await account.signTypedData({
      domain: usdcDomain(),
      types: RECEIVE_TYPES,
      primaryType: 'ReceiveWithAuthorization',
      message: {
        from: account.address,
        to: CCTP_EXTENSION,
        value: amount,
        validAfter: 0n,
        validBefore,
        nonce: authNonce,
      },
    });
  } catch {
    throw new Refusal('SIGN_FAILED', 'the authorization could not be signed');
  }
  const r = `0x${signature.slice(2, 66)}`;
  const s = `0x${signature.slice(66, 130)}`;
  const v = Number.parseInt(signature.slice(130, 132), 16);
  const forwarder = addressWord(CCTP_FORWARDER);
  const data = encodeDepositCall(
    { amount, authValidAfter: 0n, authValidBefore: validBefore, authNonce, v, r, s },
    {
      amount,
      destinationDomain: HYPEREVM_DOMAIN,
      mintRecipient: forwarder,
      destinationCaller: forwarder,
      maxFee,
      minFinalityThreshold: FAST_FINALITY,
      hookData: forwardHookData(recipient, DEX_PERPS),
    },
  );
  const out = await signed(account, {
    chainId: ARBITRUM_CHAIN_ID,
    to: CCTP_EXTENSION,
    value: 0n,
    data,
    nonce,
    gas,
    ...fees,
  });
  return { ...out, recipient };
}

/** Decision 5 (b): withdraw3 on Mainnet, to the hot wallet only, signed with the Hyperliquid wallet key. */
async function signHyperliquidWithdraw(request) {
  const account = usable('hyperliquid');
  const hot = usable('hot').address;
  if (request.hyperliquidChain !== undefined && request.hyperliquidChain !== hyperliquid.HYPERLIQUID_CHAIN) {
    throw new Refusal('HYPERLIQUID_CHAIN_REFUSED', 'withdraw3 is signed for hyperliquidChain Mainnet only');
  }
  if (typeof request.destination !== 'string' || request.destination.toLowerCase() !== hot.toLowerCase()) {
    throw new Refusal(
      'DESTINATION_REFUSED',
      'withdraw3 is signed only with the hot wallet as its destination',
    );
  }
  const amount = decimal(request.amount, 'amount');
  if (!Number.isSafeInteger(request.time) || request.time <= 0) {
    throw new Refusal('BAD_REQUEST', 'time is not a positive integer of milliseconds');
  }
  const fields = { amount, destination: hot, time: request.time };
  let signature;
  try {
    signature = await account.signTypedData({
      domain: hyperliquid.WITHDRAW_DOMAIN,
      types: hyperliquid.WITHDRAW_TYPES,
      primaryType: 'HyperliquidTransaction:Withdraw',
      message: hyperliquid.withdrawMessage(fields),
    });
  } catch {
    throw new Refusal('SIGN_FAILED', 'the withdrawal could not be signed');
  }
  return {
    action: hyperliquid.withdrawAction(fields),
    nonce: request.time,
    signature: {
      r: `0x${signature.slice(2, 66)}`,
      s: `0x${signature.slice(66, 130)}`,
      v: Number.parseInt(signature.slice(130, 132), 16),
    },
    from: account.address,
  };
}

let lastAsterNonce = 0n;

/** The V3 nonce: the current time in microseconds, strictly increasing in this process. */
function asterNonce() {
  let nonce = BigInt(Date.now()) * 1000n;
  if (nonce <= lastAsterNonce) nonce = lastAsterNonce + 1n;
  lastAsterNonce = nonce;
  return nonce.toString();
}

/**
 * Decision 5 (d): the account (the Aster wallet) and the only key that signs its V3 requests, the API wallet's. A
 * request that names another wallet to sign with is refused, and so is every request without a usable API wallet.
 */
function asterSigner(request) {
  if (request.wallet !== undefined && request.wallet !== 'asterApi') {
    throw new Refusal('ASTER_REQUEST_REFUSED', 'only the Aster API wallet key signs an Aster request');
  }
  return { user: usable('aster'), signer: usable('asterApi') };
}

/** The signed body of an Aster V3 request: `params`, then nonce, user and signer, then the signature. */
async function signedAsterBody(params, { user, signer }) {
  const nonce = asterNonce();
  const message = queryString({ ...params, nonce, user: user.address, signer: signer.address });
  let signature;
  try {
    signature = await signer.signTypedData({
      domain: REQUEST_DOMAIN,
      types: REQUEST_TYPES,
      primaryType: 'Message',
      message: { msg: message },
    });
  } catch {
    throw new Refusal('SIGN_FAILED', 'the Aster request could not be signed');
  }
  return { body: `${message}&signature=${signature}`, nonce, user: user.address, signer: signer.address };
}

/** Decision 5 (d): the request signature for the listed requests only, with their parameters only. */
async function signAsterRequest(request) {
  const key = `${request.method} ${request.path}`;
  const spec = Object.hasOwn(SIGNED_REQUESTS, key) ? SIGNED_REQUESTS[key] : null;
  if (!spec) {
    throw new Refusal('ASTER_REQUEST_REFUSED', 'the signer signs no Aster request for this method and path');
  }
  if (spec.params === null) {
    throw new Refusal('ASTER_REQUEST_REFUSED', 'the Aster withdrawal is signed only by signAsterWithdraw');
  }
  const params = request.params ?? {};
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new Refusal('BAD_REQUEST', 'params is not an object');
  }
  const allowed = Object.keys(spec.params);
  const given = Object.keys(params);
  if (given.length !== allowed.length || given.some((name) => !allowed.includes(name))) {
    throw new Refusal('ASTER_REQUEST_REFUSED', `the parameters are not exactly those of ${key}`);
  }
  const ordered = {};
  for (const name of allowed) {
    const value = params[name];
    if (typeof value !== 'string' || !spec.params[name](value)) {
      throw new Refusal('ASTER_REQUEST_REFUSED', `the parameter ${name} is not allowed for ${key}`);
    }
    ordered[name] = value;
  }
  return signedAsterBody(ordered, asterSigner(request));
}

/**
 * Decisions 5 (c) and 23: the Aster withdrawal of USDT on chain 56 or 42161 to the Aster wallet. The signer builds the
 * userSignature with the Aster wallet key (destination: the Aster wallet) and the request signature (decision 5 (d)).
 * Without a usable API wallet neither is made.
 */
async function signAsterWithdraw(request) {
  const pair = asterSigner(request);
  const account = pair.user;
  const chainId = request.chainId;
  if (chainId !== 56 && chainId !== 42161) {
    throw new Refusal('CHAIN_NOT_CONFIGURED', 'the Aster withdrawal is signed for chain 56 or 42161 only');
  }
  if (request.asset !== undefined && request.asset !== 'USDT') {
    throw new Refusal('TOKEN_NOT_CONFIGURED', 'the Aster withdrawal is signed for USDT only');
  }
  if (
    request.receiver !== undefined &&
    String(request.receiver).toLowerCase() !== account.address.toLowerCase()
  ) {
    throw new Refusal(
      'DESTINATION_REFUSED',
      'the Aster withdrawal is signed only with the Aster wallet as its destination',
    );
  }
  const amount = decimal(request.amount, 'amount');
  const fee =
    typeof request.fee === 'string' && /^0(?:\.0+)?$/.test(request.fee)
      ? request.fee
      : decimal(request.fee, 'fee');
  const userNonce = asterNonce();
  let userSignature;
  try {
    userSignature = await account.signTypedData({
      domain: aster.withdrawDomain(chainId),
      types: aster.WITHDRAW_TYPES,
      primaryType: 'Action',
      message: {
        type: 'Withdraw',
        destination: account.address,
        'destination Chain': aster.WITHDRAW_CHAIN_NAMES[chainId],
        token: 'USDT',
        amount,
        fee,
        nonce: BigInt(userNonce),
        'aster chain': 'Mainnet',
      },
    });
  } catch {
    throw new Refusal('SIGN_FAILED', 'the Aster withdrawal could not be signed');
  }
  const out = await signedAsterBody(
    {
      chainId: String(chainId),
      asset: 'USDT',
      amount,
      fee,
      receiver: account.address,
      userNonce,
      userSignature,
    },
    pair,
  );
  return { ...out, userNonce, receiver: account.address };
}

/** The public view of the exchange wallets for the ready message: addresses and refusals, never a key. */
function walletView() {
  const view = {};
  for (const id of EXCHANGE_WALLETS) {
    const wallet = wallets[id];
    if (!wallet) continue;
    view[id] = wallet.problem
      ? {
          ...(wallet.account ? { address: wallet.account.address } : {}),
          problem: { code: wallet.problem.code, message: wallet.problem.message },
        }
      : { address: wallet.account.address };
  }
  return view;
}

/** Load the exchange wallets from the values read (decision 2). */
function loadExchangeWallets(values) {
  const seen = new Map([[wallets.hot.account.address.toLowerCase(), 'hot']]);
  for (const id of EXCHANGE_WALLETS) {
    const names = WALLET_SECRETS[id];
    if (!values.has(names.key)) continue;
    const account = accountFrom(values.get(names.key));
    if (!account) {
      wallets[id] = {
        account: null,
        problem: new Refusal(
          'KEY_MALFORMED',
          `${names.key} in Doppler is not a valid 32-byte hex private key`,
        ),
      };
      continue;
    }
    let problem = addressMismatch(account, values.get(names.address)?.trim(), names);
    const twin = seen.get(account.address.toLowerCase());
    if (!problem && twin) {
      problem = new Refusal(
        'WALLET_NOT_SEPARATE',
        `${names.key} is the key of ${WALLET_LABELS[twin]}; each exchange wallet must be a wallet of its own`,
      );
    }
    if (!twin) seen.set(account.address.toLowerCase(), id);
    wallets[id] = { account, problem };
  }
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

  let values;
  const doppler = new DopplerClient(token, { env: process.env });
  token = null;
  try {
    const optional = [
      WALLET_ADDRESS_SECRET,
      ...Object.values(WALLET_SECRETS).flatMap((names) => [names.key, names.address]),
    ];
    values = await doppler.fetchSecrets([WALLET_KEY_SECRET], { optional });
  } catch (error) {
    const code = KNOWN_DOPPLER_CODES.has(error?.code) ? error.code : 'DOPPLER_ERROR';
    return die(code, DOPPLER_MESSAGES[code] ?? `Doppler read failed (${code})`);
  } finally {
    doppler.drop();
  }
  const account = accountFrom(values.get(WALLET_KEY_SECRET));
  if (!account) {
    values.clear();
    return die('KEY_MALFORMED', `${WALLET_KEY_SECRET} in Doppler is not a valid 32-byte hex private key`);
  }
  wallets.hot = {
    account,
    problem: addressMismatch(account, values.get(WALLET_ADDRESS_SECRET)?.trim(), {
      key: WALLET_KEY_SECRET,
      address: WALLET_ADDRESS_SECRET,
    }),
  };
  loadExchangeWallets(values);
  values.clear();
  write({ t: 'ready', address: account.address, wallets: walletView() });

  const ops = {
    signTransfer,
    signCctpDeposit,
    signHyperliquidWithdraw,
    signAsterRequest,
    signAsterWithdraw,
  };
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
      else if (request?.op === 'wallets') write({ id, ok: true, wallets: walletView() });
      else if (typeof request?.op === 'string' && Object.hasOwn(ops, request.op)) {
        write({ id, ok: true, ...(await ops[request.op](request)) });
      } else write({ id, ok: false, code: 'BAD_REQUEST', message: 'unknown operation' });
    } catch (error) {
      const refusal = error instanceof Refusal ? error : new Refusal('SIGN_FAILED', 'the request failed');
      write({ id, ok: false, code: refusal.code, message: refusal.message });
    }
  }
  return null;
}

main();
