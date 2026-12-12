// Spec v4, decision 8: docs/secrets.md holds one table for all eight exchanges with the API-key permissions for the
// balance and account-mode reads, transfers, top-up reads and withdrawals (used since Phase C, decision 9), and
// whether the IP whitelist applies; each cell cites the official documentation; a note records the owner's live
// checks.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const text = fs.readFileSync(new URL('../docs/secrets.md', import.meta.url), 'utf8');
const EXCHANGES = ['Binance', 'Bybit', 'OKX', 'Gate', 'Bitget', 'KuCoin', 'MEXC', 'WhiteBIT'];
const COLUMNS = [
  'Exchange',
  'Balance and account-mode reads',
  'Transfers',
  'Top-up reads (deposit address, deposit history)',
  'Withdrawals (Phase C)',
  'IP whitelist',
];
const cells = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split(' | ')
    .map((cell) => cell.trim());

test('docs/secrets.md: one permission table, one row per exchange, every cell citing official documentation', () => {
  const lines = text.split('\n');
  const headers = lines.filter((line) => line.startsWith('| Exchange | Balance and account-mode reads'));
  assert.equal(headers.length, 1, 'exactly one permission table');
  assert.deepEqual(cells(headers[0]), COLUMNS);
  const start = lines.indexOf(headers[0]) + 2;
  const rows = [];
  for (let i = start; i < lines.length && lines[i].startsWith('|'); i += 1) rows.push(cells(lines[i]));
  assert.deepEqual(
    rows.map((row) => row[0]),
    EXCHANGES,
  );
  for (const row of rows) {
    assert.equal(row.length, COLUMNS.length, row[0]);
    for (const [i, cell] of row.slice(1).entries()) {
      assert.match(cell, /\]\(https:\/\/[^)]+\)/, `${row[0]}, ${COLUMNS[i + 1]}: no documentation link`);
    }
  }
});

test('docs/secrets.md: the note on the owner live checks (2026-12-11)', () => {
  const note = text.slice(text.indexOf('### Live checks (owner, 2026-12-11)'));
  assert.ok(text.includes('### Live checks (owner, 2026-12-11)'));
  for (const seen of [
    'Permits Universal Transfer',
    '-2015 "Invalid API-key, IP, or permissions for action"',
    '"Unified Trading" is required',
    'retCode 10005',
    '"Unmatched IP"',
    '"Margin Trading (Unified Account)"',
    '`FORBIDDEN`',
    '40014 "need spot order read or spot order write permissions"',
    '40014 "need future pos read or future pos write permissions"',
    'General, Unified Account, Futures Trading, Transfer',
    '**OKX:** Read, Trade',
    '**MEXC and WhiteBIT:**',
  ]) {
    assert.ok(note.includes(seen), seen);
  }
});
