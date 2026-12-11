// The HTTP status of a failed exchange call. ccxt drops it from most error messages, and WhiteBIT
// documents a missing permission only as HTTP 403 (docs.whitebit.com, "Errors and Error Handling"), so
// the transfer adapters record it on the error: `error.httpStatus`.

const MARKED = Symbol('fundkit.httpStatus');

function marking(original) {
  return function marked(code, ...rest) {
    try {
      return original.call(this, code, ...rest);
    } catch (error) {
      if (error && typeof error === 'object' && error.httpStatus === undefined) error.httpStatus = code;
      throw error;
    }
  };
}

/** Make `client`'s exchange errors carry the response's HTTP status (once per client). Returns it. */
export function recordHttpStatus(client) {
  if (!client || client[MARKED]) return client;
  for (const name of ['handleErrors', 'handleHttpStatusCode']) {
    if (typeof client[name] === 'function') client[name] = marking(client[name]);
  }
  client[MARKED] = true;
  return client;
}
