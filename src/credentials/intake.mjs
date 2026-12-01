// The intake: the only code that reads a private card's file. It runs in a short-lived child
// process of its own (intake-child.mjs, started by intake-client.mjs), never in the MCP process,
// so a wallet secret pasted into a card never reaches the MCP process. It reads the raw bytes,
// refuses anything that is not this card's kind of value without decoding it, deletes the file
// only when it holds an acceptable value, and answers with that value or a refusal (a code and a
// fixed reason, never any of the bytes).
//
// Request: {file, card: 'token' | 'field', field?: 'apiKey' | 'secret', notBefore, discard?}.
// Answer: {ok: true, value} | {ok: true, discarded: true} (with `discard`: deleted, value not
// returned) | {ok: false, code, message?, problem?, left}. `left`: the file was left in place.

import { fieldBytesProblem, isServiceTokenBytes, walletSecretProblem } from './fields.mjs';
import { readSecretFile, removeSecretFile } from './handoff.mjs';

/** Codes of a value refused for its content (the file was read and left in place). */
export const CONTENT_REFUSALS = Object.freeze(['TOKEN_FORMAT', 'VALUE_REFUSED']);

const FIELDS = ['apiKey', 'secret'];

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
  const { file, card, field = null, notBefore, discard = false } = request ?? {};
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
    const problem = card === 'token' ? tokenProblem(buffer) : fieldBytesProblem(field, buffer);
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
