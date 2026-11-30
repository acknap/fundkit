// Coded errors and holds. A hold is an error with `hold: true`, a stable code and a plain reason;
// nothing is sent after one.

/** An Error that carries a machine-readable `code` and optional extra fields. */
export function codedError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

export function hold(code, message, extra = {}) {
  return codedError(code, message, { hold: true, ...extra });
}

export function isHold(error) {
  return Boolean(error && error.hold === true && typeof error.code === 'string');
}
