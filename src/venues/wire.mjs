// The JSON type each exchange field had on the wire (I5 at the ccxt boundary).
//
// ccxt parses every HTTP response itself (ccxt 4.5.95 js/src/base/Exchange.js:1185-1228,
// handleRestResponse -> parseJson) and may change the type of a number: when a response holds an
// integer above 2^53, it re-quotes every number of the response as a string and parses it again
// (Exchange.js:1137-1160 parseJson, 1232-1239 onJsonResponse), so a JSON number such as
// 0.5000000000000000001 reaches fundkit as the string "0.5000000000000000001", indistinguishable
// from a decimal string the exchange sent. ccxt also keeps the raw text of the last response
// (`last_http_response`, Exchange.js:1209-1211, on by default: :181 and :378), but that is one
// slot per client, overwritten by any concurrent request, so it is not used.
//
// trackWireTypes wraps the client's parseJson, which ccxt calls once per response with that
// response's own text: it parses the same text with JSON.parse (which keeps every value's JSON type)
// and records, for each object and array ccxt returns, the JSON type of each of its keys on the
// wire. wireType(holder, key) then says what the exchange actually sent.
//
// JSON.parse also turns a number token into a binary float, so `1.00000000000000001` and `1.0`
// both become the number 1. For every number token the parse records whether its source text on the
// wire had integer syntax (an optional minus and digits: no fraction, no exponent), read from the
// reviver's source-text context (JSON.parse source text access, Node.js >= 21).
// wireIntegerSyntax(holder, key) then says whether an integer-documented field was sent as one.

const WIRE = new WeakMap();
const INTEGER_SYNTAX = new WeakMap();
const INTEGER_TOKEN = /^-?(?:0|[1-9]\d*)$/;
const TRACKED = Symbol('fundkit.wireTypes');

const isContainer = (value) => value !== null && typeof value === 'object';

/** The JSON type of a parsed wire value: 'string', 'number', 'boolean', 'null', 'object', 'array'. */
function kindOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * `text` parsed with JSON.parse, and for each object and array of the result the keys whose value
 * was a number token with integer syntax on the wire (Map holder -> Set of keys).
 */
function parseWire(text) {
  const integers = new Map();
  const wire = JSON.parse(text, function revive(key, value, context) {
    if (
      typeof value === 'number' &&
      typeof context?.source === 'string' &&
      INTEGER_TOKEN.test(context.source)
    ) {
      if (!integers.has(this)) integers.set(this, new Set());
      integers.get(this).add(key);
    }
    return value;
  });
  return { wire, integers };
}

/** Record the wire type of every key of `parsed` (ccxt's value) from `wire` (the same text, as sent). */
function mirror(parsed, wire, integers) {
  if (!isContainer(parsed) || !isContainer(wire) || Array.isArray(parsed) !== Array.isArray(wire)) return;
  const kinds = new Map();
  for (const key of Object.keys(wire)) {
    kinds.set(key, kindOf(wire[key]));
    if (Object.hasOwn(parsed, key)) mirror(parsed[key], wire[key], integers);
  }
  WIRE.set(parsed, kinds);
  INTEGER_SYNTAX.set(parsed, integers.get(wire) ?? new Set());
}

/** Make `client` (a ccxt exchange) record the wire type of every response field. Returns it. */
export function trackWireTypes(client) {
  const parse = client.parseJson.bind(client);
  client.parseJson = (text) => {
    const parsed = parse(text);
    if (isContainer(parsed)) {
      let read = null;
      try {
        read = parseWire(text);
      } catch {
        read = null;
      }
      if (read) mirror(parsed, read.wire, read.integers);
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

/**
 * Whether `holder[key]` was a number token with integer syntax on the wire (no fraction, no
 * exponent): true or false for a tracked response, undefined when `holder` did not come from one.
 */
export function wireIntegerSyntax(holder, key) {
  const integers = isContainer(holder) ? INTEGER_SYNTAX.get(holder) : undefined;
  if (!integers) return undefined;
  return integers.has(key);
}
