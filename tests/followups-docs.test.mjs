// Follow-ups after slice 2 (spec v2): the documentation decisions. Decision 3: README,
// docs/secrets.md and docs/troubleshooting.md say that the keys and the Doppler session live only as
// long as the MCP process, and that the next call then asks for the Doppler Service Token again.
// Decision 10: the DEPOSIT_FLAG_UNREADABLE row lists the deposit flags of all eight exchanges.
// (Decision 4's wording: tests/followups-credentials.test.mjs. Links: tests/docs-links.test.mjs.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\s+/g, ' ');

test('decision 3: README, docs/secrets.md and docs/troubleshooting.md state the credential lifetime', () => {
  for (const file of ['README.md', 'docs/secrets.md', 'docs/troubleshooting.md']) {
    const text = read(file);
    assert.match(text, /as long as (?:fundkit's |that |the )?MCP process/, file);
    assert.match(text, /idle/, file);
    assert.match(text, /asks? for the Doppler Service Token again/, file);
  }
  assert.match(read('README.md'), /\(docs\/troubleshooting\.md#credentials-asked-for-again\)/);
  assert.match(read('docs/troubleshooting.md'), /## Credentials asked for again/);
});

test('decision 10: the DEPOSIT_FLAG_UNREADABLE row names the flags of all eight exchanges, Gate is_tag included', () => {
  const row = read('docs/reference.md').split('| `DEPOSIT_FLAG_UNREADABLE` |')[1].split(' | ')[0];
  for (const flag of [
    'Binance `depositEnable`',
    '`busy`',
    'Bybit `chainDeposit`',
    'OKX `canDep`',
    'KuCoin `isDepositEnabled`',
    'MEXC `depositEnable`',
    'WhiteBIT `can_deposit`',
    'Bitget `rechargeable`',
    'Gate `is_disabled`',
    '`is_deposit_disabled`',
    '`is_tag`',
  ]) {
    assert.ok(row.includes(flag), `${flag} in: ${row}`);
  }
});
