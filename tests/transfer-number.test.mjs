// Decision 4 (Phase B): KuCoin's futures `maxWithdrawAmount` is a JSON number on the wire. fundkit reads it
// exactly from its wire text, in plain decimal or (spec v3) exponent syntax, never through a JS number; anything
// else holds.

import assert from 'node:assert/strict';
import test from 'node:test';
import { exactWireDecimal } from '../src/transfers/common.mjs';
import { outcome, wiredVenue } from './wired.mjs';

/** The KuCoin futures account-overview `data` object as a tracked client parses `text`. */
async function overview(text) {
  const { client } = await wiredVenue('kucoin', {
    'GET /api/v1/account-overview': `{"code":"200000","data":${text}}`,
  });
  const response = await client.futuresPrivateGetAccountOverview({ currency: 'USDT' });
  return response.data;
}

const FIELD = 'KuCoin futures account-overview maxWithdrawAmount';

test('a JSON number in plain decimal syntax is read exactly from its wire text', async () => {
  const data = await overview('{"currency":"USDT","maxWithdrawAmount":12.34567891}');
  assert.equal(exactWireDecimal(data, 'maxWithdrawAmount', FIELD), '12.34567891');
  const long = await overview('{"currency":"USDT","maxWithdrawAmount":0.10000000000000000001}');
  assert.equal(exactWireDecimal(long, 'maxWithdrawAmount', FIELD), '0.10000000000000000001');
  const whole = await overview('{"currency":"USDT","maxWithdrawAmount":7}');
  assert.equal(exactWireDecimal(whole, 'maxWithdrawAmount', FIELD), '7');
});

test('a negative (also in exponent syntax), a non-number or a missing field holds; nothing is guessed', async () => {
  for (const text of [
    '{"currency":"USDT","maxWithdrawAmount":-1e-7}',
    '{"currency":"USDT","maxWithdrawAmount":-1.5E2}',
    '{"currency":"USDT","maxWithdrawAmount":-3}',
    '{"currency":"USDT","maxWithdrawAmount":null}',
    '{"currency":"USDT","maxWithdrawAmount":true}',
    '{"currency":"USDT"}',
  ]) {
    const data = await overview(text);
    const { error } = await outcome(
      Promise.resolve().then(() => exactWireDecimal(data, 'maxWithdrawAmount', FIELD)),
    );
    assert.equal(error?.code, 'TRANSFER_AVAILABLE_UNREADABLE', text);
    assert.equal(error.hold, true);
    assert.match(error.message, /nothing was moved/);
  }
});

test('a decimal JSON string is exact too; a row from an untracked client holds', async () => {
  const data = await overview('{"currency":"USDT","maxWithdrawAmount":"3.5"}');
  assert.equal(exactWireDecimal(data, 'maxWithdrawAmount', FIELD), '3.5');
  assert.throws(
    () => exactWireDecimal({ maxWithdrawAmount: 3.5 }, 'maxWithdrawAmount', FIELD),
    (error) => error.code === 'TRANSFER_AVAILABLE_UNREADABLE',
  );
});
