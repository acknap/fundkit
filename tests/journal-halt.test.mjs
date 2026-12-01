// Review round 5, decision 13 (spec version 4): the state directory is trusted local storage. If any
// journal record fails to read, parse or pass its integrity checks, fundkit refuses all signing on
// every wallet and chain until the owner resolves it (README). Such a record is "possibly sent", with
// its recorded hash, the fields that passed and the damaged fields named; fundkit never infers wallet,
// chain or nonce from data that failed a check.
//
// On 9dcf021 a damaged record was attributed by the signer, chain and nonce recovered from the very
// `tx.raw` that failed its checks: one changed hex digit gave a random signer and lifted the hold,
// and a second plan was signed with the same nonce (R1 blocking, R2-1). A record attributed to BSC
// never held Arbitrum. Each table below collects every violating case, so a failure lists them all.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { keccak256, parseTransaction, serializeTransaction } from 'viem';
import { planHash as planHashOf } from '../src/plan.mjs';
import { body } from './helpers.mjs';
import { confirm, prepare, world } from './world.mjs';

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const OTHER_WALLET = '0x70997970C51812dc3A010C8d50b3d1A2dc5F6Dc8';
const OTHER_ADDRESS = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

/** `text` with the hex digit at `index` changed to another hex digit. */
function flipDigit(text, index) {
  const digit = text[index].toLowerCase();
  const other = digit === 'f' ? 'e' : (parseInt(digit, 16) + 1).toString(16);
  return text.slice(0, index) + other + text.slice(index + 1);
}

/** The signed transaction re-serialized with one changed field and the original signature. */
function reserialize(raw, change) {
  const tx = parseTransaction(raw);
  const { r, s, yParity } = tx;
  const fields = { ...tx, ...change };
  delete fields.r;
  delete fields.s;
  delete fields.v;
  delete fields.yParity;
  return serializeTransaction(fields, { r, s, yParity });
}

/** Value-level damages inside tx.raw: each returns the damaged raw transaction. */
const RAW_DAMAGES = {
  'one hex digit in the calldata amount': (raw) => {
    const { data } = parseTransaction(raw);
    const at = raw.indexOf(data.slice(2)) + data.length - 2 - 1;
    return flipDigit(raw, at);
  },
  'one hex digit in the calldata recipient': (raw) => {
    const { data } = parseTransaction(raw);
    // selector (8 hex) + 24 hex of padding, then the 40-hex recipient: change its 5th digit.
    const at = raw.indexOf(data.slice(2)) + 8 + 24 + 4;
    return flipDigit(raw, at);
  },
  'one hex digit in the signature': (raw) => flipDigit(raw, raw.length - 3),
  'the nonce': (raw) => reserialize(raw, { nonce: parseTransaction(raw).nonce + 1 }),
  'the chain id (one hex digit)': (raw) => reserialize(raw, { chainId: parseTransaction(raw).chainId + 1 }),
};
const RAW_FIELD = {
  'one hex digit in the calldata amount': 'tx.raw.amount',
  'one hex digit in the calldata recipient': 'tx.raw.recipient',
  'one hex digit in the signature': 'tx.raw.signer',
  'the nonce': 'tx.raw.signer',
  'the chain id (one hex digit)': 'tx.raw.chainId',
};

/**
 * Every damage: {text(intact) -> file text, field: a damaged field the answer must name, hash:
 * the recorded transaction hash the answer must give (null: none is readable), file?: another file
 * name in plans/ (the record of the earlier plan is left intact then)}.
 */
function damages(intact) {
  const table = {};
  for (const [name, make] of Object.entries(RAW_DAMAGES)) {
    const raw = make(intact.tx.raw);
    assert.notEqual(raw, intact.tx.raw, name);
    table[`tx.raw: ${name}, tx.hash as journaled`] = {
      text: json({ ...intact, tx: { ...intact.tx, raw } }),
      field: 'tx.hash',
      hash: intact.tx.hash,
    };
    table[`tx.raw: ${name}, tx.hash recomputed from it`] = {
      text: json({ ...intact, tx: { ...intact.tx, raw, hash: keccak256(raw) } }),
      field: RAW_FIELD[name],
      hash: keccak256(raw),
    };
  }
  const changedHash = flipDigit(intact.tx.hash, 10);
  const withPlan = (change) => {
    const plan = { ...intact.plan, ...change };
    return json({ ...intact, plan });
  };
  const rehashed = (change) => {
    // A plan field changed and the plan hash recomputed, so the plan passes its own hash check.
    const plan = { ...intact.plan, ...change };
    delete plan.hash;
    return json({ ...intact, plan: { ...plan, hash: planHashOf(plan) } });
  };
  Object.assign(table, {
    'tx.hash: one hex digit changed': {
      text: json({ ...intact, tx: { ...intact.tx, hash: changedHash } }),
      field: 'tx.hash',
      hash: changedHash,
    },
    'tx.hash missing': {
      text: json({ ...intact, tx: { raw: intact.tx.raw, signedAt: intact.tx.signedAt } }),
      field: 'tx.hash',
      hash: null,
    },
    'tx.raw missing': {
      text: json({ ...intact, tx: { hash: intact.tx.hash, signedAt: intact.tx.signedAt } }),
      field: 'tx.raw',
      hash: intact.tx.hash,
    },
    'tx missing': { text: json({ ...intact, tx: undefined }), field: 'tx', hash: null },
    'plan amount changed': { text: withPlan({ amount: '9' }), field: 'plan.hash', hash: intact.tx.hash },
    'plan deposit address changed, plan hash recomputed': {
      text: rehashed({ depositAddress: { ...intact.plan.depositAddress, address: OTHER_ADDRESS } }),
      field: 'tx.raw.recipient',
      hash: intact.tx.hash,
    },
    'plan hot wallet changed, plan hash recomputed': {
      text: rehashed({ hotWallet: OTHER_WALLET }),
      field: 'tx.raw.signer',
      hash: intact.tx.hash,
    },
    'plan network changed to Arbitrum, plan hash recomputed': {
      text: rehashed({
        network: { key: 'arbitrum', label: 'Arbitrum One', chainId: 42161 },
        token: { ...intact.plan.token, contract: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 },
      }),
      field: 'tx.raw.chainId',
      hash: intact.tx.hash,
    },
    'plan missing': { text: json({ ...intact, plan: undefined }), field: 'plan', hash: intact.tx.hash },
    'version missing': {
      text: json({ ...intact, version: undefined }),
      field: 'version',
      hash: intact.tx.hash,
    },
    'state missing': { text: json({ ...intact, state: undefined }), field: 'state', hash: intact.tx.hash },
    'truncated file': {
      text: json(intact).slice(0, json(intact).indexOf('"signedAt"')),
      field: 'file',
      hash: intact.tx.hash,
    },
    'empty file': { text: '', field: 'file', hash: null },
    'not JSON': { text: 'this is not a journal record\n', field: 'file', hash: null },
    'a JSON array': { text: '[1, 2, 3]\n', field: 'record', hash: null },
    'a .json file in plans/ not named as a plan': {
      text: json(intact),
      file: 'backup-of-a-plan.json',
      field: 'file',
      hash: null,
    },
  });
  return table;
}

function countSignatures(session) {
  const signer = session.app.credentials.signer();
  const counter = { signs: 0 };
  const sign = signer.signTransfer.bind(signer);
  signer.signTransfer = (...args) => {
    counter.signs += 1;
    return sign(...args);
  };
  return counter;
}

async function answerOf(call) {
  try {
    const result = await call();
    try {
      return body(result);
    } catch {
      return { bare: result?.content?.[0]?.text ?? null };
    }
  } catch (error) {
    return { thrown: String(error?.message ?? error) };
  }
}

/** What is wrong with an answer about the damaged record itself (empty when nothing is). */
function possiblySentProblems(answer, { field, hash }) {
  const problems = [];
  const text = JSON.stringify(answer);
  if (answer.nothingSent === true) problems.push('nothingSent: true');
  if (/nothing was sent|nothing sent|not sent|not been confirmed/i.test(text)) {
    problems.push('says nothing was sent');
  }
  if (answer.error !== 'PLAN_CORRUPT') problems.push(`error ${JSON.stringify(answer.error)}`);
  if (answer.status !== 'unknown') problems.push(`status ${JSON.stringify(answer.status)}`);
  if (answer.possiblySent !== true) problems.push('not possiblySent');
  if (!/possibly sent/i.test(answer.message ?? '')) problems.push('message does not say possibly sent');
  const fields = (answer.damagedFields ?? []).map((entry) => entry.field);
  if (!fields.includes(field)) problems.push(`damagedFields ${JSON.stringify(fields)} lacks ${field}`);
  if (hash) {
    if (answer.txHash !== hash) {
      problems.push(`txHash ${JSON.stringify(answer.txHash)}, not the recorded ${hash}`);
    }
    if (!/as journaled|as recorded/i.test(answer.txHashSource ?? '')) {
      problems.push('txHashSource does not say recorded');
    }
    if (!/not verified/i.test(answer.txHashSource ?? '')) {
      problems.push('txHashSource does not say not verified');
    }
  } else if (answer.txHash !== undefined) {
    problems.push(`txHash ${JSON.stringify(answer.txHash)} where none is readable`);
  }
  // Wallet, chain and nonce are never taken from data that failed a check.
  if (answer.nonce !== undefined) problems.push(`nonce ${answer.nonce} at top level`);
  for (const [key, value] of Object.entries(answer.unverified ?? {})) {
    if (key !== 'note' && typeof value === 'object' && value !== null) {
      problems.push(`unverified.${key} is an object`);
    }
  }
  if (answer.unverified && !/never used/i.test(answer.unverified.note ?? '')) {
    problems.push('unverified values are not labelled as never used');
  }
  return problems;
}

test('decision 13: any damaged journal record halts every confirm on every wallet and chain; the damaged plan is possibly sent with its recorded hash and damaged fields named', async (t) => {
  // The earlier transfer was signed and journaled but never reached the node: its nonce is unused.
  const w = await world(t, { broadcastFault: 'swallow' });
  const session = await w.open();
  const earlier = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan.planId;
  const first = (await confirm(session, earlier)).answer;
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  const bsc = (await prepare(session, { exchange: 'bybit', amount: '1' })).answer.plan.planId;
  const arbitrum = (await prepare(session, { exchange: 'binance', amount: '1', network: 'arbitrum' })).answer
    .plan.planId;
  const counter = countSignatures(session);
  const cards = session.cards.length;
  const plans = path.join(w.stateDir, 'plans');
  const file = path.join(plans, `${earlier}.json`);
  const intactText = fs.readFileSync(file, 'utf8');
  const intact = JSON.parse(intactText);
  // The node takes broadcasts again: any plan that signed would now be sent.
  w.proxy.fault = null;
  const violations = [];
  for (const [name, damage] of Object.entries(damages(intact))) {
    const target = damage.file ? path.join(plans, damage.file) : file;
    fs.writeFileSync(target, damage.text);
    for (const [label, planId] of [
      ['BSC', bsc],
      ['Arbitrum', arbitrum],
    ]) {
      const answer = await answerOf(() => session.call('topup_confirm', { planId }));
      const problems = [];
      if (answer.error !== 'JOURNAL_DAMAGED') problems.push(`error ${JSON.stringify(answer.error)}`);
      if (answer.txHash) {
        problems.push(`signed ${answer.txHash}${answer.txHash === first.txHash ? ' (shared)' : ''}`);
      }
      const named = damage.file ?? `${earlier}.json`;
      if (!(answer.damagedRecords ?? []).some((record) => record.file === named)) {
        problems.push(`damagedRecords does not name ${named}`);
      }
      if (!String(answer.message ?? '').includes(named)) problems.push(`message does not name ${named}`);
      if (!/every wallet and chain|any wallet or chain/i.test(answer.message ?? '')) {
        problems.push('message does not say all signing is halted');
      }
      if (!/A damaged journal record halts all signing/.test(answer.message ?? '')) {
        problems.push('no pointer to the README procedure');
      }
      if (answer.nothingSent !== true) problems.push('the held plan does not say it sent nothing');
      if (problems.length > 0) {
        violations.push(`${name} / confirm ${label}: ${problems.join(', ')} ${JSON.stringify(answer)}`);
      }
    }
    if (!damage.file) {
      for (const tool of ['topup_status', 'topup_confirm']) {
        const answer = await answerOf(() => session.call(tool, { planId: earlier }));
        const problems = possiblySentProblems(answer, damage);
        if (problems.length > 0) {
          violations.push(
            `${name} / ${tool} of the damaged plan: ${problems.join(', ')} ${JSON.stringify(answer)}`,
          );
        }
      }
    }
    if (damage.file) fs.rmSync(target);
    fs.writeFileSync(file, intactText);
  }
  assert.deepEqual(violations, []);
  assert.equal(counter.signs, 0, 'nothing signed while a record was damaged');
  assert.equal(session.cards.length, cards, 'no card while a record was damaged');
  assert.equal(await w.hotTxCount('bsc'), 0);
  assert.equal(await w.hotTxCount('arbitrum'), 0);
  // With the record intact again: Arbitrum signs; BSC is held only by the intact earlier nonce.
  const sent = (await confirm(session, arbitrum)).answer;
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  assert.equal((await confirm(session, bsc)).answer.error, 'EARLIER_TRANSFER_UNRESOLVED');
});

test('decision 13: a damaged record never names a wallet, chain or nonce recovered from its failed data except as unverified', async (t) => {
  const w = await world(t, { broadcastFault: 'swallow' });
  const session = await w.open();
  const planId = (await prepare(session, { exchange: 'binance', amount: '1' })).answer.plan.planId;
  const first = (await confirm(session, planId)).answer;
  assert.equal(first.status, 'unknown', JSON.stringify(first));
  const file = path.join(w.stateDir, 'plans', `${planId}.json`);
  const intact = JSON.parse(fs.readFileSync(file, 'utf8'));
  // One digit in the signature, hash recomputed: the recovered signer is some random address.
  const raw = RAW_DAMAGES['one hex digit in the signature'](intact.tx.raw);
  fs.writeFileSync(file, json({ ...intact, tx: { ...intact.tx, raw, hash: keccak256(raw) } }));
  const answer = body(await session.call('topup_status', { planId }));
  assert.equal(answer.error, 'PLAN_CORRUPT', JSON.stringify(answer));
  // The plan itself passes its hash check, so its wallet and network are verified and shown as such.
  assert.equal(answer.verified.hotWallet, intact.plan.hotWallet);
  assert.equal(answer.verified.network, 'bsc');
  assert.equal(answer.explorer, `https://bscscan.com/tx/${keccak256(raw)}`);
  assert.equal(answer.hotWallet, undefined, 'no top-level wallet from the damaged record');
  assert.notEqual(answer.unverified?.signer?.toLowerCase(), intact.plan.hotWallet.toLowerCase());
  // A plan that fails its hash check: nothing of it is verified, every explorer is listed.
  fs.writeFileSync(file, json({ ...intact, plan: { ...intact.plan, amount: '9' } }));
  const unverifiedPlan = body(await session.call('topup_status', { planId }));
  assert.equal(unverifiedPlan.verified?.hotWallet, undefined, JSON.stringify(unverifiedPlan));
  assert.equal(unverifiedPlan.verified?.network, undefined);
  assert.equal(unverifiedPlan.explorer, undefined);
  assert.deepEqual(Object.keys(unverifiedPlan.explorers ?? {}).sort(), ['arbitrum', 'bsc']);
  assert.equal(unverifiedPlan.txHash, intact.tx.hash);
});
