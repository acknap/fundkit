// A real pinned ccxt client (fundkit's own factory, with wire-type tracking) whose HTTP transport
// answers from local handlers: ccxt builds, signs and parses every request itself, and no request
// leaves the process. Shared by the slice-2 venue tests.

import { ccxtClient, createVenue } from '../src/venues/index.mjs';

export const ADDRESS = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
export const HASH = '0x2e072b724d83535fe1153c28a9c3dd3c21178f6f85fde12568afa7c9eb75d3c1';
export const OTHER_HASH = `0x${'ab'.repeat(32)}`;
export const DAY = 24 * 60 * 60_000;

/** A request body: JSON, or (Binance, MEXC) form-encoded parameters. */
function parseBody(text) {
  try {
    return JSON.parse(text);
  } catch {
    return Object.fromEntries(new URLSearchParams(text));
  }
}

/**
 * `routes`: {'GET /path': handler}, where a handler is a response text, an object (sent as JSON),
 * or a function ({method, path, query, body}) => text | object | {status, text}. Every request is
 * recorded in `requests`; an unrouted request fails the call.
 */
export async function wiredVenue(exchange, routes, { password = 'p'.repeat(12) } = {}) {
  const requests = [];
  const client = await ccxtClient(exchange, {
    apiKey: 'k'.repeat(24),
    secret: 's'.repeat(24),
    ...(['okx', 'bitget', 'kucoin'].includes(exchange) ? { password } : {}),
  });
  client.fetchImplementation = async (url, options = {}) => {
    const parsed = new URL(url);
    const method = (options.method ?? 'GET').toUpperCase();
    const request = {
      method,
      path: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams),
      body: typeof options.body === 'string' && options.body ? parseBody(options.body) : null,
      rawBody: typeof options.body === 'string' ? options.body : null,
      headers: { ...(options.headers ?? {}) },
    };
    requests.push(request);
    const handler = routes[`${method} ${parsed.pathname}`];
    if (handler === undefined) throw new Error(`unexpected request ${method} ${parsed.pathname}`);
    let out = typeof handler === 'function' ? handler(request) : handler;
    if (typeof out !== 'string' && !(out && typeof out.text === 'string' && 'status' in out)) {
      out = JSON.stringify(out);
    }
    const { status = 200, text } = typeof out === 'string' ? { text: out } : out;
    return new Response(text, { status, headers: { 'content-type': 'application/json' } });
  };
  return { client, venue: createVenue(exchange, client), requests };
}

/** The settled value or error of a promise, for table-driven assertions. */
export async function outcome(promise) {
  try {
    return { value: await promise };
  } catch (error) {
    return { error };
  }
}
