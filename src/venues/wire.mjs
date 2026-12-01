// The JSON type each exchange field had on the wire (I5 at the ccxt boundary).
//
// ccxt parses every HTTP response itself (ccxt 4.5.85 js/src/base/Exchange.js:1181-1222,
// handleRestResponse -> parseJson) and may change the type of a number: when a response holds an
// integer above 2^53, it re-quotes every number of the response as a string and parses it again
// (Exchange.js:1133-1156 parseJson, 1228-1235 onJsonResponse), so a JSON number such as
// 0.5000000000000000001 reaches fundkit as the string "0.5000000000000000001", indistinguishable
// from a decimal string the exchange sent. ccxt also keeps the raw text of the last response
// (`last_http_response`, Exchange.js:1205-1207, on by default: :123 and :318), but that is one
// slot per client, overwritten by any concurrent request, so it is not used.
//
// trackWireTypes wraps the client's parseJson, which ccxt calls once per response with that
// response's own text: it parses the same text with JSON.parse (which keeps every value's JSON type)
// and records, for each object and array ccxt returns, the JSON type of each of its keys on the
// wire. wireType(holder, key) then says what the exchange actually sent.

const WIRE = new WeakMap();
const TRACKED = Symbol('fundkit.wireTypes');

const isContainer = (value) => value !== null && typeof value === 'object';

/** The JSON type of a parsed wire value: 'string', 'number', 'boolean', 'null', 'object', 'array'. */
function kindOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/** Record the wire type of every key of `parsed` (ccxt's value) from `wire` (the same text, as sent). */
function mirror(parsed, wire) {
  if (!isContainer(parsed) || !isContainer(wire) || Array.isArray(parsed) !== Array.isArray(wire)) return;
  const kinds = new Map();
  for (const key of Object.keys(wire)) {
    kinds.set(key, kindOf(wire[key]));
    if (Object.hasOwn(parsed, key)) mirror(parsed[key], wire[key]);
  }
  WIRE.set(parsed, kinds);
}

/** Make `client` (a ccxt exchange) record the wire type of every response field. Returns it. */
export function trackWireTypes(client) {
  const parse = client.parseJson.bind(client);
  client.parseJson = (text) => {
    const parsed = parse(text);
    if (isContainer(parsed)) {
      let wire;
      try {
        wire = JSON.parse(text);
      } catch {
        wire = undefined;
      }
      mirror(parsed, wire);
    }
    return parsed;
  };
  client[TRACKED] = true;
  return client;
}

/** Whether `client` records wire types (a real ccxt client from ccxtClient). */
export function tracksWireTypes(client) {
  return Boolean(client && client[TRACKED] === true);
}

/**
 * The JSON type `holder[key]` had on the wire ('string', 'number', ..., 'absent'), or undefined
 * when `holder` did not come from a tracked response (a test fake, or a value ccxt built itself).
 */
export function wireType(holder, key) {
  const kinds = isContainer(holder) ? WIRE.get(holder) : undefined;
  if (!kinds) return undefined;
  return kinds.has(key) ? kinds.get(key) : 'absent';
}
