// What a journal record can be trusted for. A record is trusted only when it is intact: readable
// JSON, version 1, an untampered plan (its hash and fields), a known state, and for a state at or
// after signing a signed transaction that decodes, hashes to the journaled hash, was signed by the
// plan's hot wallet and is exactly the plan's transfer. Only a trusted record in a state before any
// signing attempt (`prepared`, `refused`) may ever be answered "nothing sent". Every other record
// (unreadable, unparsable, failing a check, missing fields, unknown state) is possibly sent: the
// answers about it and the wallet nonce check use only what can be recovered from it (`hints`).

import {
  decodeFunctionData,
  erc20Abi,
  getAddress,
  isAddress,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
} from 'viem';
import { NETWORKS, networkByChainId } from './networks.mjs';
import { planHash } from './plan.mjs';

/** Journal states before any signing attempt: nothing can have been sent. */
export const PRE_SIGNING_STATES = Object.freeze(['prepared', 'refused']);
/** Journal states at or after signing ('rejected': written by fundkit 0.3.0 at a3572aa). */
export const TX_STATES = Object.freeze(['signed', 'broadcast', 'unknown', 'rejected']);

const HASH = /^0x[0-9a-fA-F]{64}$/;
const UNITS = /^[1-9]\d*$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The decoded signed transaction and its hash, or null when `raw` does not decode. */
function decodeRaw(raw) {
  if (typeof raw !== 'string' || !/^0x[0-9a-fA-F]+$/.test(raw)) return null;
  try {
    const tx = parseTransaction(raw);
    if (!Number.isInteger(tx.chainId) || !Number.isInteger(tx.nonce)) return null;
    return { tx, hash: keccak256(raw) };
  } catch {
    return null;
  }
}

async function signerOf(raw) {
  try {
    return getAddress(await recoverTransactionAddress({ serializedTransaction: raw }));
  } catch {
    return null;
  }
}

/**
 * Text-level recovery from a file that is not readable JSON (for example truncated): the first
 * signed transaction, transaction hash, hot wallet, chain id and network key that the text holds.
 * fundkit writes records as indented JSON, so the field names are found as written.
 */
function salvageText(text) {
  if (typeof text !== 'string' || text.length === 0) return {};
  const pick = (pattern) => pattern.exec(text)?.[1];
  const chainId = pick(/"chainId"\s*:\s*(\d{1,12})\b/);
  return {
    raw: pick(/"raw"\s*:\s*"(0x[0-9a-fA-F]+)"/),
    hash: pick(/"hash"\s*:\s*"(0x[0-9a-fA-F]{64})"/),
    hotWallet: pick(/"hotWallet"\s*:\s*"(0x[0-9a-fA-F]{40})"/),
    chainId: chainId === undefined ? undefined : Number(chainId),
    networkKey: pick(/"key"\s*:\s*"([a-z]+)"/),
    state: pick(/"state"\s*:\s*"([A-Za-z_-]{1,40})"/),
  };
}

/** The first reason why a parsed record is not intact, or null. */
function planProblem(id, record) {
  if (!isObject(record)) return 'is not a JSON object';
  if (record.version !== 1) return `has version ${JSON.stringify(record.version ?? null)}, not 1`;
  const { plan } = record;
  if (!isObject(plan)) return 'has no plan';
  let hash;
  try {
    hash = planHash(plan);
  } catch {
    return 'has a plan that cannot be hashed';
  }
  if (plan.hash !== hash) return 'fails its hash check';
  if (plan.planId !== id) return `names plan ${JSON.stringify(plan.planId ?? null)}, not ${id}`;
  const key = plan.network?.key;
  const network = typeof key === 'string' && Object.hasOwn(NETWORKS, key) ? NETWORKS[key] : null;
  if (!network || plan.network.chainId !== network.chainId) return 'names no known network';
  if (typeof plan.hotWallet !== 'string' || !isAddress(plan.hotWallet, { strict: false })) {
    return 'has no readable hot-wallet address';
  }
  if (
    typeof plan.depositAddress?.address !== 'string' ||
    !isAddress(plan.depositAddress.address, { strict: false })
  ) {
    return 'has no readable deposit address';
  }
  if (typeof plan.amountUnits !== 'string' || !UNITS.test(plan.amountUnits)) return 'has no readable amount';
  if (typeof plan.expiresAt !== 'string' || Number.isNaN(Date.parse(plan.expiresAt))) {
    return 'has no readable expiry';
  }
  return null;
}

/** The first reason why the journaled transaction of a record at or after signing is not intact, or null. */
async function txProblem(record) {
  const { plan, tx } = record;
  if (!isObject(tx)) return `is journaled as ${JSON.stringify(record.state)} but holds no transaction`;
  const decoded = decodeRaw(tx.raw);
  if (!decoded) return 'holds a signed transaction that cannot be decoded';
  if (typeof tx.hash !== 'string' || tx.hash.toLowerCase() !== decoded.hash.toLowerCase()) {
    return 'holds a transaction hash that is not the hash of its signed transaction';
  }
  const network = NETWORKS[plan.network.key];
  if (decoded.tx.chainId !== network.chainId) {
    return "holds a signed transaction for another chain than its plan's";
  }
  const signer = await signerOf(tx.raw);
  if (!signer || signer.toLowerCase() !== plan.hotWallet.toLowerCase()) {
    return "holds a signed transaction that the plan's hot wallet did not sign";
  }
  let call;
  try {
    call = decodeFunctionData({ abi: erc20Abi, data: decoded.tx.data });
  } catch {
    return 'holds a signed transaction that is not a token transfer';
  }
  const ok =
    decoded.tx.to?.toLowerCase() === network.usdt.toLowerCase() &&
    (decoded.tx.value ?? 0n) === 0n &&
    call.functionName === 'transfer' &&
    String(call.args[0]).toLowerCase() === plan.depositAddress.address.toLowerCase() &&
    call.args[1] === BigInt(plan.amountUnits);
  if (!ok) return "holds a signed transaction that is not its plan's transfer";
  return null;
}

/** The first reason why a parsed record is not intact, or null. */
async function recordProblem(id, record) {
  const problem = planProblem(id, record);
  if (problem) return problem;
  const { state } = record;
  if (typeof state !== 'string') return 'has no state';
  if (PRE_SIGNING_STATES.includes(state)) {
    if (record.tx !== undefined) {
      return `is journaled as ${JSON.stringify(state)} but holds a transaction field`;
    }
    if (state === 'refused') {
      const { refusal } = record;
      if (!isObject(refusal) || typeof refusal.code !== 'string' || typeof refusal.message !== 'string') {
        return 'is journaled as "refused" without a readable refusal';
      }
    }
    return null;
  }
  if (!TX_STATES.includes(state)) return `has the unknown state ${JSON.stringify(state)}`;
  return txProblem(record);
}

/**
 * What can be recovered from a damaged record (any field may be null): the transaction hash and
 * where it came from, its nonce, the wallet and chain it belongs to, and the journaled state.
 */
async function recover(entry) {
  const record = isObject(entry.record) ? entry.record : null;
  const salvaged = record ? {} : salvageText(entry.text);
  const plan = isObject(record?.plan) ? record.plan : {};
  const raw = record ? (isObject(record.tx) ? record.tx.raw : undefined) : salvaged.raw;
  const recordedHash = record ? (isObject(record.tx) ? record.tx.hash : undefined) : salvaged.hash;
  const decoded = decodeRaw(raw);
  const signer = decoded ? await signerOf(raw) : null;
  const plannedWallet = record ? plan.hotWallet : salvaged.hotWallet;
  const wallet =
    signer ??
    (typeof plannedWallet === 'string' && isAddress(plannedWallet, { strict: false })
      ? getAddress(plannedWallet.toLowerCase())
      : null);
  const key = record ? plan.network?.key : salvaged.networkKey;
  const keyNetwork = typeof key === 'string' && Object.hasOwn(NETWORKS, key) ? NETWORKS[key] : null;
  const plannedChain = record ? plan.network?.chainId : salvaged.chainId;
  const chainId =
    decoded?.tx.chainId ??
    (Number.isInteger(plannedChain) && networkByChainId(plannedChain) ? plannedChain : null) ??
    keyNetwork?.chainId ??
    null;
  let hash = null;
  let hashSource = null;
  if (decoded) {
    hash = decoded.hash;
    hashSource =
      'computed from the signed transaction in a damaged journal record (it fails its integrity check; not verified)';
  } else if (typeof recordedHash === 'string' && HASH.test(recordedHash)) {
    hash = recordedHash;
    hashSource = 'a damaged journal record (it fails its integrity check; not verified)';
  }
  const state = record ? record.state : salvaged.state;
  return {
    hash,
    hashSource,
    recordedHash: typeof recordedHash === 'string' && recordedHash !== hash ? recordedHash : null,
    nonce: decoded ? decoded.tx.nonce : null,
    wallet,
    chainId,
    network: chainId === null ? null : (networkByChainId(chainId) ?? null),
    state: typeof state === 'string' ? state : null,
  };
}

/**
 * Inspect one journal entry ({id, record, text, problem} from Journal#read or Journal#list).
 * Trusted: {id, trusted: true, record, preSigning, wallet, chainId, network, hash, nonce}.
 * Damaged: {id, trusted: false, damage, record (parsed or null), hints (see recover)}.
 */
export async function inspectRecord(entry) {
  const { id } = entry;
  const damage = entry.problem ?? (await recordProblem(id, entry.record));
  if (damage) {
    return { id, trusted: false, damage, record: entry.record ?? null, hints: await recover(entry) };
  }
  const { record } = entry;
  const network = NETWORKS[record.plan.network.key];
  const decoded = record.tx ? decodeRaw(record.tx.raw) : null;
  return {
    id,
    trusted: true,
    record,
    preSigning: PRE_SIGNING_STATES.includes(record.state),
    wallet: getAddress(record.plan.hotWallet.toLowerCase()),
    chainId: network.chainId,
    network,
    hash: decoded ? decoded.hash : null,
    nonce: decoded ? decoded.tx.nonce : null,
  };
}
