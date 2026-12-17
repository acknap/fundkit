// The pinned ccxt client of a wallet exchange (Hyperliquid, Aster), built by fundkit's own factory with wire-type
// tracking, whose HTTP transport answers from local handlers: no request leaves the process (spec "Hyperliquid and
// Aster in fundkit" v2, required tests). `routes`: {'POST /info': handler, ...}; a handler is a response text, an
// object or array (sent as JSON), a function (request) => one of those or {status, text}, or `lost` (throws, as a
// dropped connection). Every request is recorded in `requests` with its parsed body.

import { ccxtClient } from '../src/venues/index.mjs';

export const lostAnswer = () => {
  throw new TypeError('fetch failed (the connection was dropped after the request was sent)');
};

function parseBody(text) {
  if (typeof text !== 'string' || text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return Object.fromEntries(new URLSearchParams(text));
  }
}

export async function wiredWallet(exchange, routes) {
  const requests = [];
  const client = await ccxtClient(exchange);
  client.fetchImplementation = async (url, options = {}) => {
    const parsed = new URL(url);
    const method = (options.method ?? 'GET').toUpperCase();
    const request = {
      method,
      host: parsed.host,
      path: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams),
      rawQuery: parsed.search.slice(1),
      body: parseBody(options.body),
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
  return { client, requests };
}
