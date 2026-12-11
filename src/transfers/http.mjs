// The HTTP status and the raw body of a failed exchange call. ccxt drops the status from most error messages, and
// WhiteBIT documents a missing permission only as HTTP 403 (docs.whitebit.com, "Errors and Error Handling"), so
// the transfer adapters record it on the error: `error.httpStatus`. ccxt also drops the body when it matches an
// error by its message text: Binance's -1002 "You are not authorized to execute this request." becomes
// PermissionDenied "binance You are not authorized to execute this request." (ccxt 4.5.95 binance.js handleErrors,
// exceptions.exact), without Binance's code; the body as the exchange sent it is kept as `error.responseBody`
// (common.mjs errorBody reads it first).

const MARKED = Symbol('fundkit.httpStatus');

/** `bodyAt`: the index of the response body text among the wrapped method's arguments. */
function marking(original, bodyAt) {
  return function marked(...args) {
    try {
      return original.apply(this, args);
    } catch (error) {
      if (error && typeof error === 'object') {
        if (error.httpStatus === undefined) error.httpStatus = args[0];
        if (error.responseBody === undefined && typeof args[bodyAt] === 'string') {
          error.responseBody = args[bodyAt];
        }
      }
      throw error;
    }
  };
}

// ccxt 4.5.95 Exchange.js handleRestResponse: handleErrors(code, reason, url, method, headers, body, ...) and
// handleHttpStatusCode(code, reason, url, method, body).
const BODY_AT = Object.freeze({ handleErrors: 5, handleHttpStatusCode: 4 });

/** Make `client`'s exchange errors carry the response's HTTP status and body (once per client). Returns it. */
export function recordHttpStatus(client) {
  if (!client || client[MARKED]) return client;
  for (const [name, bodyAt] of Object.entries(BODY_AT)) {
    if (typeof client[name] === 'function') client[name] = marking(client[name], bodyAt);
  }
  client[MARKED] = true;
  return client;
}
