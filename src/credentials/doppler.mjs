// Minimal Doppler client: one endpoint, an explicit name filter, nothing cached.
// https://docs.doppler.com/reference/secrets-download
//
// Used by the intake process (exchange API credentials only) and by the signer process (the
// hot-wallet key and, if present, its address only). Error messages never contain a token or a secret value.

import { codedError } from '../errors.mjs';

export const DOPPLER_API = 'https://api.doppler.com';
const DOWNLOAD_PATH = '/v3/configs/config/secrets/download';
const REQUEST_TIMEOUT_MS = 15_000;
const LOOPBACK_TEST_API = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/;

/** Doppler service tokens only; personal and CLI tokens reach every project and are refused. */
export const SERVICE_TOKEN_PATTERN = /^dp\.st\.(?:[a-z0-9\-_]{2,35}\.)?[a-zA-Z0-9]{40,44}$/;

/** The API base: Doppler, or (FUNDKIT_DOPPLER_API) a loopback test server, never anywhere else. */
export function dopplerApiBase(env = process.env) {
  const override = env.FUNDKIT_DOPPLER_API;
  if (!override) return DOPPLER_API;
  if (LOOPBACK_TEST_API.test(override)) return override;
  throw codedError('DOPPLER_API_REFUSED', 'FUNDKIT_DOPPLER_API may only point to a loopback test server');
}

function isDopplerMetadata(name) {
  return name.startsWith('DOPPLER_');
}

/** Overwrite every value of a parsed response so it is not kept around by accident. */
function scrub(body) {
  for (const name of Object.keys(body)) body[name] = null;
}

export class DopplerClient {
  #token;
  #base;

  constructor(token, { env = process.env } = {}) {
    this.#token = token;
    this.#base = dopplerApiBase(env);
  }

  /** The token, for handing to the signer process over its stdin. */
  token() {
    return this.#token;
  }

  /** Forget the token; every later request fails with TOKEN_DROPPED. */
  drop() {
    this.#token = null;
  }

  /**
   * Fetch exactly `names` (and `optional`) and return a Map name -> value. A response with any name
   * that was not requested (other than Doppler's own metadata) is refused whole; a missing or empty
   * name of `names` fails with MISSING_SECRETS and the list in `missing`. A name of `optional` that
   * the config omits is absent from the Map; one the config holds with a string value is in the Map
   * with that value as is, even when it is empty or whitespace (present, not absent: the caller
   * decides what an empty value means); one it holds with any other JSON value is in the Map as ''.
   */
  async fetchSecrets(names, { optional = [] } = {}) {
    const body = await this.#download([...names, ...optional]);
    const required = new Set(names);
    const allowed = new Set(optional);
    const values = new Map();
    let unexpected = 0;
    for (const [name, value] of Object.entries(body)) {
      if (required.has(name)) {
        if (typeof value === 'string' && value.length > 0) values.set(name, value);
      } else if (allowed.has(name)) {
        // Present with a non-string JSON value (null, a number, false, an object): present and not
        // a value, kept as '' so the caller refuses it without ever seeing or echoing it.
        values.set(name, typeof value === 'string' ? value : '');
      } else if (!isDopplerMetadata(name)) {
        unexpected += 1;
      }
    }
    scrub(body);
    if (unexpected > 0) {
      values.clear();
      throw codedError(
        'DOPPLER_UNEXPECTED_SECRETS',
        `Doppler returned ${unexpected} secret(s) that were not requested; refusing them all`,
      );
    }
    const missing = names.filter((name) => !values.has(name));
    if (missing.length > 0) {
      values.clear();
      throw codedError('MISSING_SECRETS', `missing or empty in the Doppler config: ${missing.join(', ')}`, {
        missing,
      });
    }
    return values;
  }

  async #download(names) {
    if (!this.#token) throw codedError('TOKEN_DROPPED', 'the session no longer holds a token');
    const url = new URL(DOWNLOAD_PATH, this.#base);
    url.searchParams.set('format', 'json');
    url.searchParams.set('include_dynamic_secrets', 'false');
    url.searchParams.set('secrets', names.join(','));

    let response;
    try {
      response = await fetch(url, {
        headers: { authorization: `Bearer ${this.#token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch (error) {
      if (error?.name === 'TimeoutError') {
        throw codedError('DOPPLER_TIMEOUT', `Doppler did not answer within ${REQUEST_TIMEOUT_MS / 1000} s`);
      }
      throw codedError('DOPPLER_UNAVAILABLE', 'Doppler is unreachable');
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw httpError(response.status);
    }
    let body;
    try {
      body = await response.json();
    } catch {
      throw codedError('DOPPLER_BAD_RESPONSE', 'Doppler returned no JSON');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw codedError('DOPPLER_BAD_RESPONSE', 'unexpected Doppler response');
    }
    return body;
  }
}

function httpError(status) {
  if (status === 401 || status === 403) {
    return codedError(
      'TOKEN_REJECTED',
      `Doppler rejected the service token (HTTP ${status}: expired, revoked or wrong)`,
    );
  }
  if (status === 429) return codedError('DOPPLER_RATE_LIMITED', 'Doppler rate limit (HTTP 429)');
  return codedError('DOPPLER_UNAVAILABLE', `Doppler answered HTTP ${status}`);
}
