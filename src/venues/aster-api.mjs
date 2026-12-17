// Aster requests (spec "Hyperliquid and Aster in fundkit" v2, decisions 5 (c), 5 (d), 20 to 23). The signer signs each
// request for a listed method and path only (src/aster.mjs SIGNED_REQUESTS) and returns its whole body; fundkit sends
// that body with the pinned ccxt client as its HTTP client (`client.fetch`), which signs nothing. A GET carries the
// signed string as its query, a POST as its form-encoded body (the official demo's way). Sources: src/aster.mjs.

import { ASTER_FAPI, SIGNED_REQUESTS } from '../aster.mjs';
import { hold } from '../errors.mjs';

/**
 * The Aster documented error codes that answer a request fundkit sends as refused (nothing was done), from the
 * futures V3 document's error list (github.com/asterdex/api-docs at 4dbab47, "Error codes"); every other answer,
 * among them -1000 UNKNOWN, -1001 DISCONNECTED, -1006 UNEXPECTED_RESP, -1007 TIMEOUT and -1016
 * SERVICE_SHUTTING_DOWN, is unknown.
 */
export const REFUSAL_CODES = Object.freeze({
  '-1002': 'UNAUTHORIZED: You are not authorized to execute this request.',
  '-1003': 'TOO_MANY_REQUESTS',
  '-1011': 'NON_WHITE_LIST: this IP cannot access this route',
  '-1013': 'INVALID_MESSAGE',
  '-1020': 'UNSUPPORTED_OPERATION',
  '-1022': 'INVALID_SIGNATURE: Signature for this request is not valid.',
  '-1100': 'ILLEGAL_CHARS',
  '-1101': 'TOO_MANY_PARAMETERS',
  '-1102': 'MANDATORY_PARAM_EMPTY_OR_MALFORMED',
  '-1103': 'UNKNOWN_PARAM',
  '-1104': 'UNREAD_PARAMETERS',
  '-1105': 'PARAM_EMPTY',
  '-1106': 'PARAM_NOT_REQUIRED',
  '-1108': 'BAD_ASSET',
  '-1109': 'BAD_ACCOUNT',
  '-1111': 'BAD_PRECISION',
  '-1113': 'WITHDRAW_NOT_NEGATIVE',
  '-1130': 'INVALID_PARAMETER',
  '-2014': 'BAD_API_KEY_FMT',
  '-2015': 'REJECTED_MBX_KEY: Invalid API-key, IP, or permissions for action.',
  '-2018': 'BALANCE_NOT_SUFFICIENT',
  '-4050': 'CROSS_BALANCE_INSUFFICIENT',
  '-4055': 'AMOUNT_MUST_BE_POSITIVE',
  '-4114': 'INVALID_CLIENT_TRAN_ID_LEN',
  '-4115': 'DUPLICATED_CLIENT_TRAN_ID: clientTranId is duplicated (fundkit sends each transfer id once)',
});

/** Observed 2026-12-14: "No agent found", the answer to a request of an API wallet that the account did not approve. */
export const NOT_APPROVED_CODE = '-1000';
/** Observed 2026-12-16: "This function can only be used after deposit", for an account before its first deposit. */
export const BEFORE_DEPOSIT_CODE = '-5050';

/** The permission refusals: the request signer lacks the permission, or the IP is not whitelisted (decision 24). */
export const PERMISSION_CODES = Object.freeze(['-1002', '-1011', '-2015']);

export function asterApi(client, wallet) {
  async function signer() {
    const running = await wallet.signer();
    if (!running) {
      throw Object.assign(hold('HOT_WALLET_LOCKED', 'the wallet signer is not running'), {
        beforeSend: true,
      });
    }
    return running;
  }

  async function sign(fn) {
    try {
      return await fn(await signer());
    } catch (error) {
      // Nothing was sent: the signer refused (its code) or is not running.
      throw Object.assign(
        hold(
          error?.code ?? 'SIGNER_FAILED',
          `the signer did not sign the Aster request (${error?.message ?? 'error'})`,
        ),
        {
          beforeSend: true,
        },
      );
    }
  }

  function send(method, url, body) {
    if (method === 'GET') return client.fetch(`${url}?${body}`, 'GET', {}, undefined);
    return client.fetch(url, 'POST', { 'Content-Type': 'application/x-www-form-urlencoded' }, body);
  }

  return {
    /** One signed request of SIGNED_REQUESTS; resolves to the parsed answer. */
    async request(method, path, params = {}) {
      const spec = SIGNED_REQUESTS[`${method} ${path}`];
      if (!spec) throw hold('ASTER_REQUEST_REFUSED', `fundkit sends no Aster request ${method} ${path}`);
      const signed = await sign((running) => running.signAsterRequest({ method, path, params }));
      return send(method, `${spec.base}${path}`, signed.body);
    },

    /** Decision 23: the one withdrawal POST (signed with its userSignature); resolves to {answer, signed}. */
    async withdraw({ chainId, amount, fee }) {
      const signed = await sign((running) => running.signAsterWithdraw({ chainId, amount, fee }));
      return { signed, answer: await send('POST', `${ASTER_FAPI}/fapi/v3/aster/user-withdraw`, signed.body) };
    },
  };
}
