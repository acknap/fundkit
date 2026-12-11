// Signed requests to KuCoin's unified-account API v2 (`/api/ua/v2/...`). ccxt 4.5.95 signs only the
// `/api/ua/v1` paths (kucoin.js sign(): apiName 'utaPrivate'), so fundkit signs these itself, as KuCoin
// documents for an API key of version 2 (https://www.kucoin.com/docs-new/authentication): KC-API-SIGN is the
// base64 HMAC-SHA256, with the API secret, of timestamp + method + path (with its query) + body; KC-API-
// PASSPHRASE the base64 HMAC-SHA256 of the passphrase. The request goes through the client's own `fetch`, so
// ccxt parses the answer (and wire.mjs records its JSON types) and raises KuCoin's error codes as usual.

import crypto from 'node:crypto';

const BASE = 'https://api.kucoin.com';

const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('base64');

/** `method` ('GET' or 'POST') of `/api/ua/v2/<path>` with `params` (query for GET, JSON body for POST). */
export async function uaRequest(client, method, path, params = {}) {
  const entries = Object.entries(params).filter(([, value]) => value !== undefined);
  let endpoint = `/api/ua/v2/${path}`;
  let body = '';
  if (method === 'GET') {
    if (entries.length > 0) {
      endpoint += `?${new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString()}`;
    }
  } else {
    body = JSON.stringify(Object.fromEntries(entries));
  }
  const timestamp = String(Date.now());
  const headers = {
    'KC-API-KEY': client.apiKey,
    'KC-API-SIGN': hmac(client.secret, `${timestamp}${method}${endpoint}${body}`),
    'KC-API-TIMESTAMP': timestamp,
    'KC-API-PASSPHRASE': hmac(client.secret, client.password),
    'KC-API-KEY-VERSION': '2',
    ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }),
  };
  return client.fetch(`${BASE}${endpoint}`, method, headers, method === 'GET' ? undefined : body);
}
