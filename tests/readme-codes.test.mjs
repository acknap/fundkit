// Repair round 8 (README codes): every error, hold and failure code string in src/ appears in the
// "Hold and refusal codes" table (spec v3: moved to docs/reference.md), by its exact name; and the
// section no longer claims that every hold carries `nothingSent: true` (the signed-but-not-broadcast answer does not). On c6ff89f
// JOURNAL_WRITE_FAILED, JOURNAL_VERIFY_FAILED, PLAN_CHANGED, BROADCAST_UNKNOWN and others were
// missing from the table, and it said "Every hold says that nothing was sent (`nothingSent: true`)".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REFERENCE = path.join(ROOT, 'docs', 'reference.md');

/**
 * Upper-case names in src/ that are not codes: environment variables fundkit reads or passes to
 * the signer, and the Doppler secret name of the hot-wallet key. Each must still occur in src/.
 */
const NOT_CODES = [
  'FUNDKIT_RPC_BSC',
  'FUNDKIT_RPC_ARBITRUM',
  'FUNDKIT_DOPPLER_API',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'HOT_WALLET_PRIVATE_KEY',
  'HOT_WALLET_EVM_ADDRESS',
];

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.mjs') ? [full] : [];
  });
}

/** Every quoted upper-snake-case string literal in src/ ('A_B', "A_B" or `A_B`). */
function literalsInSource() {
  const names = new Set();
  for (const file of [...sourceFiles(path.join(ROOT, 'src')), path.join(ROOT, 'bin', 'fundkit.mjs')]) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/(['"`])([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\1/g)) names.add(match[2]);
  }
  return names;
}

/** The "Hold and refusal codes" section, through the line before the next heading. */
function codesSection() {
  const readme = fs.readFileSync(REFERENCE, 'utf8');
  const start = readme.indexOf('\n## Hold and refusal codes\n');
  assert.ok(start >= 0, 'docs/reference.md has the codes section');
  const rest = readme.slice(readme.indexOf('\n', start + 1) + 1);
  const end = rest.search(/^#/m);
  return rest.slice(0, end < 0 ? undefined : end);
}

/** The names in backticks in the first column of the section's table. */
function tableCodes(section) {
  const codes = new Set();
  for (const line of section.split('\n')) {
    if (!line.startsWith('| `')) continue;
    const first = line.split('|')[1];
    for (const match of first.matchAll(/`([A-Z][A-Z0-9_]*)`/g)) codes.add(match[1]);
  }
  return codes;
}

test('README codes: every error, hold and failure code string in src/ is in the codes table', () => {
  const literals = literalsInSource();
  for (const name of NOT_CODES) assert.ok(literals.has(name), `${name} is still used in src/`);
  const codes = [...literals].filter((name) => !NOT_CODES.includes(name)).sort();
  const table = tableCodes(codesSection());
  const missing = codes.filter((code) => !table.has(code));
  assert.deepEqual(missing, [], `codes missing from the codes table: ${missing.join(', ')}`);
  // The ones named by the review are among them.
  for (const code of ['JOURNAL_WRITE_FAILED', 'JOURNAL_VERIFY_FAILED', 'PLAN_CHANGED', 'BROADCAST_UNKNOWN']) {
    assert.ok(codes.includes(code), `${code} is a code in src/`);
    assert.ok(table.has(code), `${code} is in the table`);
  }
  // No wildcard entries: every code is named.
  assert.doesNotMatch(codesSection(), /`[A-Z_]+\*`/);
});

test('README codes: the section does not claim that every hold carries nothingSent', () => {
  const section = codesSection();
  assert.doesNotMatch(section, /Every hold says that nothing was sent/);
  // The signed-but-not-journaled answer is named as the exception, with its hash.
  assert.match(section, /broadcastAttempted: false/);
  assert.match(section, /no `nothingSent`/);
});

// Repair round 11: `nothingSent: true` means that this call sent nothing. For DUPLICATE_TRANSACTION
// with a damaged record, the identical transaction that record names may already have been sent.
test("README codes: nothingSent means this call sent nothing; DUPLICATE_TRANSACTION says the damaged record's twin may have been sent", () => {
  const section = codesSection().replace(/\s+/g, ' ');
  assert.match(section, /`nothingSent: true` means that this call sent nothing/);
  const row = codesSection()
    .split('\n')
    .find((line) => line.startsWith('| `DUPLICATE_TRANSACTION`'));
  assert.ok(row, 'the DUPLICATE_TRANSACTION row');
  assert.match(row, /this confirm sent nothing \(`nothingSent: true`\)/);
  assert.match(row, /may already have been sent under the damaged record/);
});
