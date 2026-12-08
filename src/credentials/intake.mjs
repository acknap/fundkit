// The intake: the only code that reads a private card's file. It runs in a short-lived child
// process of its own (intake-child.mjs, started by intake-client.mjs), never in the MCP process,
// so a wallet secret pasted into a card never reaches the MCP process. It reads the raw bytes,
// refuses anything that is not this card's kind of value without decoding it, deletes the file
// only when it holds an acceptable value, and answers with that value or a refusal (a code and a
// fixed reason, never any of the bytes).
//
// Request: {file, card: 'token' | 'field', field?: 'apiKey' | 'secret' | 'password', notBefore, discard?,
// hotWallet?}. `hotWallet`: the hot wallet's 0x address as the signer reported it (public data, never
// the key), or null; a field value of exactly 64 hex digits is refused when it is that wallet's key,
// and always without it (fields.mjs, walletSecretProblem).
// Answer: {ok: true, value} | {ok: true, discarded: true} (with `discard`: deleted, value not
// returned) | {ok: false, code, message?, problem?, left}. `left`: the file was left in place.
//
// The intake also downloads the exchange API credentials from Doppler (intakeDoppler), so that a
// wallet secret stored there under an exchange name never reaches the MCP process either: request
// {kind: 'doppler', token, api, names, hotWallet?}; answer {ok: true, values: {name: value}} with only accepted
// values, or {ok: false, code, message?, problem?, missing?} (never any value).

import { DOPPLER_API, DopplerClient } from './doppler.mjs';
import { dopplerNames, EXCHANGES } from './exchanges.mjs';
import { fieldBytesProblem, isServiceTokenBytes, walletSecretProblem } from './fields.mjs';
import { readSecretFile, removeSecretFile } from './handoff.mjs';

/** Codes of a value refused for its content (the file was read and left in place). */
export const CONTENT_REFUSALS = Object.freeze(['TOKEN_FORMAT', 'VALUE_REFUSED']);

const FIELDS = ['apiKey', 'secret', 'password'];

function tokenProblem(bytes) {
  return (
    walletSecretProblem(bytes) ??
    (isServiceTokenBytes(bytes) ? null : 'the value is not a Doppler Service Token (dp.st.…)')
  );
}

/**
 * Read, check and (only when acceptable) delete one card file. `observe(buffer)` sees the buffer
 * read (tests check it is never decoded when refused, and zeroed on every path).
 */
export function intakeSecretFile(request, { observe = () => {} } = {}) {
  const { file, card, field = null, notBefore, discard = false, hotWallet = null } = request ?? {};
  if (
    !['token', 'field'].includes(card) ||
    (card === 'field' && !FIELDS.includes(field)) ||
    !Number.isFinite(notBefore)
  ) {
    return { ok: false, code: 'BAD_REQUEST', message: 'the intake request is malformed', left: true };
  }
  let read;
  try {
    read = readSecretFile(file, { delivery: { notBefore } });
  } catch (error) {
    return {
      ok: false,
      code: typeof error.code === 'string' ? error.code : 'FILE_UNSAFE',
      message: error.message,
      left: true,
    };
  }
  const { buffer, stat } = read;
  observe(buffer);
  try {
    if (buffer.length === 0) {
      return { ok: false, code: 'FILE_EMPTY', message: 'the secret file was empty', left: true };
    }
    const problem = card === 'token' ? tokenProblem(buffer) : fieldBytesProblem(field, buffer, { hotWallet });
    if (problem) {
      return { ok: false, code: card === 'token' ? 'TOKEN_FORMAT' : 'VALUE_REFUSED', problem, left: true };
    }
    try {
      removeSecretFile(file, stat);
    } catch (error) {
      return { ok: false, code: error.code ?? 'FILE_NOT_CONSUMED', message: error.message, left: true };
    }
    if (discard) return { ok: true, discarded: true };
    return { ok: true, value: buffer.toString('utf8') };
  } finally {
    buffer.fill(0);
  }
}

/** The Doppler names of exchange API credentials (src/credentials/exchanges.mjs), name -> field. */
const EXCHANGE_NAMES = new Map(
  Object.keys(EXCHANGES).flatMap((exchange) =>
    dopplerNames(exchange).map((name) => [
      name,
      { _APIKEY: 'apiKey', _SECRET: 'secret', _PASSWORD: 'password' }[/_[A-Z]+$/.exec(name)[0]],
    ]),
  ),
);

/**
 * Download exactly `names` from Doppler with `token` (`api`: the API base the MCP process
 * validated; a loopback test server or Doppler) and check every value on its bytes as a card's
 * field (`hotWallet`: the signer's address, as for a card): a wallet secret, or anything that cannot
 * be an API key or secret, refuses the whole download (DOPPLER_VALUE_REFUSED, naming the secret and
 * why, never its value).
 */
export async function intakeDoppler(request) {
  const { token, api = null, names, hotWallet = null } = request ?? {};
  if (
    typeof token !== 'string' ||
    !Array.isArray(names) ||
    names.length === 0 ||
    !names.every((name) => typeof name === 'string' && EXCHANGE_NAMES.has(name)) ||
    (api !== null && typeof api !== 'string')
  ) {
    return { ok: false, code: 'BAD_REQUEST', message: 'the Doppler intake request is malformed' };
  }
  let values;
  try {
    const env = api && api !== DOPPLER_API ? { FUNDKIT_DOPPLER_API: api } : {};
    values = await new DopplerClient(token, { env }).fetchSecrets(names);
  } catch (error) {
    return {
      ok: false,
      code: typeof error?.code === 'string' ? error.code : 'DOPPLER_ERROR',
      message: typeof error?.message === 'string' ? error.message : 'the Doppler read failed',
      ...(Array.isArray(error?.missing) ? { missing: error.missing } : {}),
    };
  }
  const accepted = {};
  try {
    for (const name of names) {
      const bytes = Buffer.from(values.get(name), 'utf8');
      const problem = fieldBytesProblem(EXCHANGE_NAMES.get(name), bytes, { hotWallet });
      bytes.fill(0);
      if (problem) {
        return {
          ok: false,
          code: 'DOPPLER_VALUE_REFUSED',
          problem: `the Doppler secret ${name} was refused: ${problem}; nothing from Doppler was kept`,
        };
      }
      accepted[name] = values.get(name);
    }
  } finally {
    values.clear();
  }
  return { ok: true, values: accepted };
}
