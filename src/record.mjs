// What a journal record can be trusted for (decision 13: the state directory is trusted local
// storage). A record is trusted only when it is intact: readable JSON, version 1, an untampered plan
// (its hash and fields), a known state, and for a state at or after signing a signed transaction
// that decodes, hashes to the journaled hash, was signed by the plan's hot wallet on the plan's
// chain and is exactly the plan's transfer. Only a trusted record in a state before any signing
// attempt (`prepared`, `refused`) may ever be answered "nothing sent". Every other record
// (unreadable, unparsable, failing a check, missing fields, unknown state) is possibly sent: its plan
// is never signed or sent again, and it contributes nothing to any other plan's nonce (spec v5).
// For such a record every failed check is named; what its damaged bytes decode to is shown only as
// unverified and never used.
//
// The nonce: before signing, confirm journals the nonce it chose for the plan as a field of its own,
// `nonceReservation` {planId, planHash, chainId, nonce}, bound to the plan. A record at or after
// signing is intact only when it holds that reservation, bound to its own plan id, plan hash and
// chain, and the signed transaction's nonce is the reserved one: a record that carries another
// plan's (otherwise valid) transaction, or none, fails. Its nonce is never taken from the raw bytes
// alone.

import {
  decodeFunctionData,
  erc20Abi,
  getAddress,
  isAddress,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
} from 'viem';
import { ASTER_VAULTS } from './aster.mjs';
import { depositProblems } from './cctp.mjs';
import { isNetworkToken, NETWORKS } from './networks.mjs';
import { planHash } from './plan.mjs';

/** Journal states before any signing attempt: nothing can have been sent. */
export const PRE_SIGNING_STATES = Object.freeze(['prepared', 'refused']);
/** Journal states at or after signing ('rejected': written by fundkit 0.3.0 at a3572aa). */
export const TX_STATES = Object.freeze(['signed', 'broadcast', 'unknown', 'rejected']);

const HASH = /^0x[0-9a-fA-F]{64}$/;

/** How a damaged record's transaction hash is labelled wherever it is shown (status and inspect). */
export const JOURNALED_HASH_SOURCE =
  'the transaction hash as journaled in a damaged record (the record fails its integrity checks, so this hash is not verified)';
const UNITS = /^[1-9]\d*$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The token contract a plan's transaction must call: the plan's own token when it is a token of its network (spec
 * "Hyperliquid and Aster in fundkit" v2, decision 8), else the network's USDT contract, as for every record written
 * before (their token is that USDT).
 */
export function planTokenContract(plan, network) {
  if (!network) return null;
  return isObject(plan) && isNetworkToken(network, plan.token) ? plan.token.contract : network.usdt;
}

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
 * The signed transaction, transaction hash and state as written in a file that is not readable
 * JSON (for example truncated). fundkit writes records as indented JSON, so the field names are
 * found as written. They are only reported (unverified), never used for a decision.
 */
function salvageText(text) {
  if (typeof text !== 'string' || text.length === 0) return {};
  const pick = (pattern) => pattern.exec(text)?.[1];
  return {
    raw: pick(/"raw"\s*:\s*"(0x[0-9a-fA-F]+)"/),
    hash: pick(/"hash"\s*:\s*"(0x[0-9a-fA-F]{64})"/),
    state: pick(/"state"\s*:\s*"([A-Za-z_-]{1,40})"/),
  };
}

/**
 * The plan checks of a parsed record. Every check runs (none stops the others), so every damaged
 * field is named. `planVerified`: the plan passes its own hash check (its fields are as they were
 * journaled); the other checks say whether each field is usable.
 */
function checkPlan(id, record, fail) {
  if (record.version !== 1) fail('version', `is ${JSON.stringify(record.version ?? null)}, not 1`);
  const { plan } = record;
  if (!isObject(plan)) {
    fail('plan', 'is missing or not an object');
    return { planVerified: false, network: null };
  }
  let planVerified = false;
  try {
    planVerified = plan.hash === planHash(plan);
  } catch {
    planVerified = false;
  }
  if (!planVerified) {
    fail(
      'plan.hash',
      'does not match the plan fields (a plan field or the hash changed after it was journaled)',
    );
  }
  if (plan.planId !== id) fail('plan.planId', `is ${JSON.stringify(plan.planId ?? null)}, not ${id}`);
  const key = plan.network?.key;
  const network = typeof key === 'string' && Object.hasOwn(NETWORKS, key) ? NETWORKS[key] : null;
  if (!network || plan.network.chainId !== network.chainId) fail('plan.network', 'names no known network');
  if (typeof plan.hotWallet !== 'string' || !isAddress(plan.hotWallet, { strict: false })) {
    fail('plan.hotWallet', 'is not a readable address');
  }
  if (
    typeof plan.depositAddress?.address !== 'string' ||
    !isAddress(plan.depositAddress.address, { strict: false })
  ) {
    fail('plan.depositAddress', 'is not a readable address');
  }
  if (typeof plan.amountUnits !== 'string' || !UNITS.test(plan.amountUnits)) {
    fail('plan.amountUnits', 'is not a readable amount');
  }
  if (typeof plan.expiresAt !== 'string' || Number.isNaN(Date.parse(plan.expiresAt))) {
    fail('plan.expiresAt', 'is not a readable time');
  }
  return { planVerified, network };
}

/**
 * The checks of the journaled transaction against the plan. Every check runs. Returns what the
 * signed bytes decode to (null when they do not decode), which the caller trusts only when every
 * check of the record passed.
 */
async function checkTx(record, network, fail) {
  const { plan, tx } = record;
  if (isObject(plan) && plan.route?.kind === 'cctp') return checkCctpTx(record, network, fail);
  if (!isObject(tx)) {
    fail('tx', `is missing, but the record is journaled as ${JSON.stringify(record.state ?? null)}`);
    return null;
  }
  const recordedHash = typeof tx.hash === 'string' && HASH.test(tx.hash) ? tx.hash : null;
  if (!recordedHash) fail('tx.hash', 'is missing or not a transaction hash');
  if (tx.raw === undefined) {
    fail('tx.raw', 'is missing');
    return null;
  }
  const decoded = decodeRaw(tx.raw);
  if (!decoded) {
    fail('tx.raw', 'does not decode as a signed transaction');
    return null;
  }
  if (recordedHash && recordedHash.toLowerCase() !== decoded.hash.toLowerCase()) {
    fail('tx.hash', 'is not the hash of tx.raw (one of them changed after it was journaled)');
  }
  const signer = await signerOf(tx.raw);
  const out = { ...decoded, signer, recipient: null, amountUnits: null };
  if (!network || decoded.tx.chainId !== network.chainId) {
    fail('tx.raw.chainId', `is ${decoded.tx.chainId}, not the plan's chain id`);
  }
  const wallet = isObject(plan) && typeof plan.hotWallet === 'string' ? plan.hotWallet.toLowerCase() : null;
  if (!signer || signer.toLowerCase() !== wallet) {
    fail('tx.raw.signer', "is not the plan's hot wallet (the signature or a signed field changed)");
  }
  const contract = planTokenContract(plan, network);
  if (!contract || decoded.tx.to?.toLowerCase() !== contract.toLowerCase()) {
    fail('tx.raw.to', "is not the plan's token contract");
  }
  if ((decoded.tx.value ?? 0n) !== 0n) fail('tx.raw.value', 'is not 0');
  let call = null;
  try {
    call = decodeFunctionData({ abi: erc20Abi, data: decoded.tx.data });
  } catch {
    call = null;
  }
  if (!call || call.functionName !== 'transfer') {
    fail('tx.raw.function', 'is not an ERC-20 transfer');
    return out;
  }
  out.recipient = String(call.args[0]);
  out.amountUnits = String(call.args[1]);
  const deposit = isObject(plan) ? plan.depositAddress?.address : undefined;
  if (typeof deposit !== 'string' || out.recipient.toLowerCase() !== deposit.toLowerCase()) {
    fail('tx.raw.recipient', "is not the plan's deposit address");
  }
  if (!isObject(plan) || out.amountUnits !== plan.amountUnits) {
    fail('tx.raw.amount', "is not the plan's amount");
  }
  return out;
}

/**
 * Decision 18: the checks of a Hyperliquid plan's journaled CCTP deposit. Every field of the signed call is checked
 * against the plan (src/cctp.mjs depositProblems): the recipient is the plan's Hyperliquid wallet, both amounts the
 * plan's amount, the maximum fee the plan's, the signer and the authorization the hot wallet's.
 */
async function checkCctpTx(record, network, fail) {
  const { plan, tx } = record;
  if (!isObject(tx)) {
    fail('tx', `is missing, but the record is journaled as ${JSON.stringify(record.state ?? null)}`);
    return null;
  }
  const recordedHash = typeof tx.hash === 'string' && HASH.test(tx.hash) ? tx.hash : null;
  if (!recordedHash) fail('tx.hash', 'is missing or not a transaction hash');
  const decoded = tx.raw === undefined ? null : decodeRaw(tx.raw);
  if (!decoded) {
    fail('tx.raw', tx.raw === undefined ? 'is missing' : 'does not decode as a signed transaction');
    return null;
  }
  if (recordedHash && recordedHash.toLowerCase() !== decoded.hash.toLowerCase()) {
    fail('tx.hash', 'is not the hash of tx.raw (one of them changed after it was journaled)');
  }
  const signer = await signerOf(tx.raw);
  if (!network || decoded.tx.chainId !== network.chainId) {
    fail('tx.raw.chainId', `is ${decoded.tx.chainId}, not the plan's chain id`);
  }
  const route = plan.route;
  if (
    typeof plan.depositAddress?.address !== 'string' ||
    typeof route.recipient !== 'string' ||
    plan.depositAddress.address.toLowerCase() !== route.recipient.toLowerCase()
  ) {
    fail('plan.route', "names another recipient than the plan's Hyperliquid wallet");
  }
  const { problems, decoded: call } = await depositProblems(tx.raw, {
    hotWallet: plan.hotWallet,
    recipient: route.recipient,
    amountUnits: UNITS.test(String(plan.amountUnits)) ? plan.amountUnits : '0',
    maxFeeUnits: /^\d+$/.test(String(route.maxFeeUnits)) ? route.maxFeeUnits : '0',
    signedBy: signer ?? '0x0',
  });
  for (const problem of problems) {
    const [field, ...rest] = problem.split(' ');
    fail(
      field.startsWith('tx.') ? field : 'tx.raw.deposit',
      field.startsWith('tx.') ? rest.join(' ') : problem,
    );
  }
  return {
    ...decoded,
    signer,
    recipient: call?.hook?.recipient ?? null,
    amountUnits: call?.call ? String(call.call.deposit.amount) : null,
  };
}

/**
 * Decisions 10, 12 and 13: the checks of an Aster plan's step 2 (`record.step2`), when present: its nonce reservation
 * is bound to this plan, its chain and the Aster wallet; once signed, its transaction decodes, hashes to the journaled
 * hash, was signed by the plan's Aster wallet on the plan's chain and is exactly the USDT transfer of the plan's
 * amount to the Aster vault of that chain, with the reserved nonce. Returns what it decodes to.
 */
async function checkStep2(id, record, network, fail) {
  const { plan, step2 } = record;
  if (step2 === undefined) return null;
  if (!isObject(step2) || plan?.route?.kind !== 'aster') {
    fail('step2', 'is present, but the plan is not an Aster plan with two steps');
    return null;
  }
  const wallet = typeof plan.route.wallet === 'string' ? plan.route.wallet.toLowerCase() : null;
  const reservation = step2.nonceReservation;
  if (
    !isObject(reservation) ||
    reservation.planId !== id ||
    reservation.planHash !== plan.hash ||
    !network ||
    reservation.chainId !== network.chainId ||
    typeof reservation.wallet !== 'string' ||
    reservation.wallet.toLowerCase() !== wallet ||
    !Number.isSafeInteger(reservation.nonce) ||
    reservation.nonce < 0
  ) {
    fail('step2.nonceReservation', "is not bound to this plan, its chain and the plan's Aster wallet");
  }
  if (!['reserved', 'signed', 'broadcast', 'unknown'].includes(step2.state)) {
    fail('step2.state', `is ${JSON.stringify(step2.state ?? null)}`);
  }
  if (step2.state === 'reserved') {
    if (step2.tx !== undefined) fail('step2.tx', 'is present, but step 2 is journaled as reserved');
    return null;
  }
  const tx = step2.tx;
  if (!isObject(tx)) {
    fail('step2.tx', 'is missing');
    return null;
  }
  const decoded = decodeRaw(tx.raw);
  if (!decoded) {
    fail('step2.tx.raw', 'does not decode as a signed transaction');
    return null;
  }
  if (typeof tx.hash !== 'string' || tx.hash.toLowerCase() !== decoded.hash.toLowerCase()) {
    fail('step2.tx.hash', 'is not the hash of step2.tx.raw');
  }
  const signer = await signerOf(tx.raw);
  if (!signer || signer.toLowerCase() !== wallet) {
    fail('step2.tx.raw.signer', "is not the plan's Aster wallet");
  }
  if (!network || decoded.tx.chainId !== network.chainId) {
    fail('step2.tx.raw.chainId', "is not the plan's chain id");
  }
  const contract = planTokenContract(plan, network);
  if (!contract || decoded.tx.to?.toLowerCase() !== contract.toLowerCase()) {
    fail('step2.tx.raw.to', "is not the plan's token contract");
  }
  if ((decoded.tx.value ?? 0n) !== 0n) fail('step2.tx.raw.value', 'is not 0');
  let call = null;
  try {
    call = decodeFunctionData({ abi: erc20Abi, data: decoded.tx.data });
  } catch {
    call = null;
  }
  const vault = network ? ASTER_VAULTS[network.chainId] : null;
  if (!call || call.functionName !== 'transfer') {
    fail('step2.tx.raw.function', 'is not an ERC-20 transfer');
  } else {
    if (!vault || String(call.args[0]).toLowerCase() !== vault.toLowerCase()) {
      fail('step2.tx.raw.recipient', "is not the Aster vault of the plan's network");
    }
    if (String(call.args[1]) !== plan.amountUnits) fail('step2.tx.raw.amount', "is not the plan's amount");
  }
  if (isObject(reservation) && decoded.tx.nonce !== reservation.nonce) {
    fail('step2.nonceReservation', "nonce is not step 2's signed nonce");
  }
  return { ...decoded, signer };
}

/**
 * The checks of the nonce reservation against the plan (and, when given, the signed transaction):
 * `required` for a state at or after signing; for `prepared`/`refused` it is optional (a confirm
 * that reserved a nonce and then stopped before signing). Every check runs.
 */
function checkReservation(id, record, network, decoded, { required }, fail) {
  const reservation = record.nonceReservation;
  if (reservation === undefined && !required) return;
  if (!isObject(reservation)) {
    fail(
      'nonceReservation',
      'is missing or not an object (the nonce chosen for this plan was not journaled before signing)',
    );
    return;
  }
  const { plan } = record;
  if (reservation.planId !== id) fail('nonceReservation', 'is bound to another plan id');
  if (!isObject(plan) || typeof plan.hash !== 'string' || reservation.planHash !== plan.hash) {
    fail('nonceReservation', 'is bound to another plan hash');
  }
  if (!network || reservation.chainId !== network.chainId) {
    fail('nonceReservation', "is bound to another chain than the plan's");
  }
  if (!Number.isSafeInteger(reservation.nonce) || reservation.nonce < 0) {
    fail('nonceReservation', 'nonce is not a nonnegative integer');
  } else if (decoded && decoded.tx.nonce !== reservation.nonce) {
    fail(
      'nonceReservation',
      `nonce ${reservation.nonce} is not the signed transaction's nonce (the transaction is not the one signed for this plan)`,
    );
  }
}

/** Every check of one parsed record: {failed: [{field, problem}], planVerified, network, decoded}. */
async function checkRecord(id, record) {
  const failed = [];
  const fail = (field, problem) => failed.push({ field, problem });
  if (!isObject(record)) {
    fail('record', 'is not a JSON object');
    return { failed, planVerified: false, network: null, decoded: null };
  }
  const { planVerified, network } = checkPlan(id, record, fail);
  const { state } = record;
  let decoded = null;
  if (typeof state !== 'string') {
    fail('state', 'is missing');
  } else if (PRE_SIGNING_STATES.includes(state)) {
    if (record.tx !== undefined) {
      fail('tx', `is present, but the record is journaled as ${JSON.stringify(state)}`);
    }
    if (state === 'refused') {
      const { refusal } = record;
      if (!isObject(refusal) || typeof refusal.code !== 'string' || typeof refusal.message !== 'string') {
        fail('refusal', 'is missing or unreadable');
      }
    }
    checkReservation(id, record, network, null, { required: false }, fail);
    return { failed, planVerified, network, decoded };
  } else if (!TX_STATES.includes(state)) {
    fail('state', `is the unknown state ${JSON.stringify(state)}`);
  }
  // A state at or after signing, or a missing or unknown one with a transaction field: check it.
  if (TX_STATES.includes(state) || record.tx !== undefined) {
    decoded = await checkTx(record, network, fail);
    checkReservation(id, record, network, decoded, { required: true }, fail);
  }
  const step2 = await checkStep2(id, record, network, fail);
  return { failed, planVerified, network, decoded, step2 };
}

/** One failed check in words. */
const inWords = ({ field, problem }) => `${field} ${problem}`;

/**
 * The plan fields that passed their checks: only when the plan passes its hash check (otherwise
 * any of them may have changed, and none is verified).
 */
function verifiedFields(record, planVerified, failed) {
  if (!planVerified) return {};
  const bad = new Set(failed.map((entry) => entry.field));
  const { plan } = record;
  const out = {};
  if (!bad.has('plan.planId')) out.planId = plan.planId;
  if (typeof plan.exchange === 'string') out.exchange = plan.exchange;
  if (!bad.has('plan.network')) out.network = plan.network.key;
  if (!bad.has('plan.hotWallet')) out.hotWallet = getAddress(plan.hotWallet.toLowerCase());
  if (!bad.has('plan.depositAddress')) out.depositAddress = plan.depositAddress.address;
  if (!bad.has('plan.amountUnits') && typeof plan.amount === 'string') out.amount = plan.amount;
  if (!bad.has('plan.expiresAt')) out.expiresAt = plan.expiresAt;
  return out;
}

/** What signed bytes that failed a check decode to (for display only), or null. */
async function decodeForDisplay(raw) {
  const decoded = decodeRaw(raw);
  if (!decoded) return null;
  let call = null;
  try {
    call = decodeFunctionData({ abi: erc20Abi, data: decoded.tx.data });
  } catch {
    call = null;
  }
  const transfer = call?.functionName === 'transfer';
  return {
    ...decoded,
    signer: await signerOf(raw),
    recipient: transfer ? String(call.args[0]) : null,
    amountUnits: transfer ? String(call.args[1]) : null,
  };
}

/** What damaged signed bytes decode to: shown only as unverified, never used for any decision. */
function unverifiedValues(decoded) {
  if (!decoded) return null;
  return {
    note: 'decoded from data that failed an integrity check: unverified, never used by fundkit for any decision',
    hashOfSignedBytes: decoded.hash,
    signer: decoded.signer,
    chainId: decoded.tx.chainId,
    nonce: decoded.tx.nonce,
    recipient: decoded.recipient,
    amountUnits: decoded.amountUnits,
  };
}

/**
 * Inspect one journal entry ({id, file?, record, text, problem, misnamed?} from Journal#read or
 * #list). Trusted: {id, file, trusted: true, record, preSigning, wallet, chainId, network, hash,
 * nonce, transfer}. Damaged: {id, file, trusted: false, damage (every failed check in words), damagedFields
 * ([{field, problem}]), verified (plan fields that passed, only when the plan passes its hash
 * check), network (the verified network or null), recordedHash (the transaction hash as journaled,
 * unverified, or null), journalState, unverified (what damaged signed bytes decode to, or null),
 * record (parsed or null)}. Nothing of a damaged record is trusted (decision 13). A `misnamed` entry
 * (another `.json` file in plans/) is always damaged (`file` names why); its content is still
 * checked as a record of the plan it names, so its recorded hash and verified fields are reported.
 */
export async function inspectRecord(entry) {
  const { id } = entry;
  const file = entry.file ?? `${id}.json`;
  const named = entry.misnamed ? [{ field: 'file', problem: entry.misnamed }] : [];
  if (entry.problem) {
    const salvaged = salvageText(entry.text);
    const damagedFields = [...named, { field: 'file', problem: entry.problem }];
    return {
      id,
      file,
      trusted: false,
      damage: `the file ${damagedFields.map((field) => field.problem).join('; ')}`,
      damagedFields,
      verified: {},
      network: null,
      recordedHash: salvaged.hash ?? null,
      journalState: salvaged.state ?? null,
      unverified: unverifiedValues(await decodeForDisplay(salvaged.raw)),
      record: null,
    };
  }
  const { record } = entry;
  // A misnamed file is checked as a record of the plan it names (its name is damage of its own).
  const claimed = entry.misnamed && isObject(record) && isObject(record.plan) ? record.plan.planId : id;
  const checked = await checkRecord(claimed, record);
  const { planVerified, network, decoded, step2 } = checked;
  const failed = [...named, ...checked.failed];
  if (failed.length > 0) {
    const tx = isObject(record) && isObject(record.tx) ? record.tx : null;
    const verified = verifiedFields(record, planVerified, failed);
    return {
      id,
      file,
      trusted: false,
      damage: `${entry.misnamed ? 'the file ' : ''}fails its integrity checks: ${failed.map(inWords).join('; ')}`,
      damagedFields: failed,
      verified,
      network: verified.network ? NETWORKS[verified.network] : null,
      recordedHash: tx && typeof tx.hash === 'string' && HASH.test(tx.hash) ? tx.hash : null,
      journalState: isObject(record) && typeof record.state === 'string' ? record.state : null,
      unverified: unverifiedValues(decoded),
      record,
    };
  }
  return {
    id,
    file,
    trusted: true,
    record,
    preSigning: PRE_SIGNING_STATES.includes(record.state),
    wallet: getAddress(record.plan.hotWallet.toLowerCase()),
    chainId: network.chainId,
    network,
    hash: decoded ? decoded.hash : null,
    // The reserved nonce, which every check above found equal to the signed transaction's.
    nonce: decoded ? record.nonceReservation.nonce : null,
    // The verified transfer (null before signing): the plan's token, recipient and amount.
    transfer: decoded
      ? {
          token: planTokenContract(record.plan, network),
          recipient: decoded.recipient,
          amountUnits: decoded.amountUnits,
        }
      : null,
    // Decision 12: an Aster plan's step 2 as journaled and verified ({wallet, chainId, nonce, hash, state}), or null.
    step2: record.step2
      ? {
          wallet: getAddress(record.plan.route.wallet.toLowerCase()),
          chainId: network.chainId,
          nonce: record.step2.nonceReservation.nonce,
          hash: step2 ? step2.hash : null,
          state: record.step2.state,
        }
      : null,
  };
}
