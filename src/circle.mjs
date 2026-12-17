// The Circle attestation API, read without a key, for the Hyperliquid CCTP top-up (spec "Hyperliquid and Aster in
// fundkit" v2, decisions 6 and 18 (d), (g), (h)). Requests go through an injectable `fetch` (tests answer locally).
//
// Sources (read 2026-12-13): Circle developer docs, "CCTP APIs": GET /v2/burn/USDC/fees/{sourceDomain}/{destDomain}
// (query forward, hyperCoreDeposit) answers [{finalityThreshold, minimumFee, forwardFee: {low, med, high}}] (the
// reference page says `medium`; the API answers `med`, observed 2026-12-13); the forward fee is in USDC units (observed
// 200000 = 0.2 USDC, equal to the feeExecuted of real deposits). GET /v2/messages/{sourceDomain}?transactionHash=
// answers 404 until Circle indexed the burn, then {messages: [{status (pending_confirmations, complete), delayReason,
// forwardState (PENDING, COMPLETE), forwardTxHash, eventNonce, decodedMessage: {destinationDomain, decodedMessageBody:
// {mintRecipient, amount, maxFee, feeExecuted, hookData, messageSender}}}]}.

import { hold } from './errors.mjs';
import { ARBITRUM_DOMAIN, FAST_FINALITY, HYPEREVM_DOMAIN, MAX_FEE_LIMIT_UNITS } from './cctp.mjs';
import { formatUnits } from './amount.mjs';

export const CIRCLE_API = 'https://iris-api.circle.com';
const TIMEOUT_MS = 20_000;
export const FEE_PATH = `/v2/burn/USDC/fees/${ARBITRUM_DOMAIN}/${HYPEREVM_DOMAIN}?forward=true&hyperCoreDeposit=true`;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function createCircle({ fetch = globalThis.fetch } = {}) {
  async function get(path) {
    let response;
    try {
      response = await fetch(`${CIRCLE_API}${path}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw hold('CIRCLE_UNAVAILABLE', `the Circle API could not be read (${error?.name ?? 'error'})`);
    }
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: response.status, body };
  }

  return {
    /**
     * Decision 18 (d): the plan's maximum fee, the forwardFee.med of the fast-transfer entry (finalityThreshold
     * 1000). A missing entry, a minimumFee other than 0 or a fee above 1 USDC is refused.
     */
    async maxFee() {
      const { status, body } = await get(FEE_PATH);
      if (status !== 200 || !Array.isArray(body)) {
        throw hold(
          'CCTP_FEE_UNREADABLE',
          `the Circle fee read answered HTTP ${status}${Array.isArray(body) ? '' : ' without a list'}`,
        );
      }
      const entries = body.filter((entry) => isObject(entry) && entry.finalityThreshold === FAST_FINALITY);
      if (entries.length !== 1) {
        throw hold(
          'CCTP_FEE_UNREADABLE',
          `Circle lists ${entries.length} fee entries with finalityThreshold ${FAST_FINALITY} (fast transfer), not one`,
        );
      }
      const [entry] = entries;
      if (entry.minimumFee !== 0) {
        throw hold(
          'CCTP_FEE_REFUSED',
          `Circle's fast-transfer entry has minimumFee ${JSON.stringify(entry.minimumFee ?? null)}, not 0; fundkit sets ` +
            'only a fixed maximum fee',
        );
      }
      const med = isObject(entry.forwardFee) ? entry.forwardFee.med : undefined;
      if (!Number.isSafeInteger(med) || med < 0) {
        throw hold(
          'CCTP_FEE_UNREADABLE',
          `Circle's forwardFee.med is ${JSON.stringify(med ?? null)}, not a whole number of USDC units`,
        );
      }
      const units = BigInt(med);
      if (units > MAX_FEE_LIMIT_UNITS) {
        throw hold(
          'CCTP_FEE_REFUSED',
          `Circle's fee is ${formatUnits(units, 6)} USDC, above the 1 USDC fundkit accepts`,
        );
      }
      return {
        maxFeeUnits: units.toString(),
        maxFee: formatUnits(units, 6),
        source: `GET ${CIRCLE_API}${FEE_PATH}: forwardFee.med of finalityThreshold ${FAST_FINALITY}`,
      };
    },

    /**
     * The messages Circle lists for the burn transaction `hash` on Arbitrum One: {listed: false, http} for a 404 (not
     * indexed yet), {listed: true, messages} for a 200 with a messages list; any other answer is CIRCLE_UNAVAILABLE.
     */
    async messages(hash) {
      const { status, body } = await get(`/v2/messages/${ARBITRUM_DOMAIN}?transactionHash=${hash}`);
      if (status === 404) return { listed: false, http: 404 };
      if (status !== 200 || !isObject(body) || !Array.isArray(body.messages)) {
        throw hold(
          'CIRCLE_UNAVAILABLE',
          `the Circle message read answered HTTP ${status} without a messages list`,
        );
      }
      return { listed: true, messages: body.messages };
    },
  };
}
