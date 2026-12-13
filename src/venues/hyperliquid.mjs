// Hyperliquid as a top-up destination (spec "Hyperliquid and Aster in fundkit" v2, decisions 7, 16 and 18): USDC on
// Arbitrum One only, credited to the Hyperliquid wallet's perpetuals on HyperCore by one Circle CCTP transaction from
// the hot wallet (src/cctp.mjs). The "deposit address" of the plan is the Hyperliquid wallet the signer derived from its
// key. The plan's route carries the maximum fee read from Circle before the card; the credit is proved by the four
// proofs of src/cctp-proofs.mjs. fundkit never relays a CCTP message.

import { compareDecimal, subtractDecimal } from '../amount.mjs';
import { proveCredit } from '../cctp-proofs.mjs';
import { CCTP_EXTENSION, DEX_PERPS, FAST_FINALITY, HYPEREVM_DOMAIN, MIN_AMOUNT } from '../cctp.mjs';
import { createCircle } from '../circle.mjs';
import { hold } from '../errors.mjs';
import { HYPEREVM, NETWORKS } from '../networks.mjs';
import { modeUnreadable } from '../transfers/hyperliquid.mjs';
import { hyperliquidInfo } from './hyperliquid-info.mjs';

const LABEL = 'Hyperliquid';
/**
 * The gas limit of the CCTP deposit. The call carries a signature only the signer can make, so it cannot be estimated
 * before signing; real deposits used 170,989 to 175,783 gas on 2026-12-13 (Arbitrum receipts of BatchDepositForBurn
 * transactions), so 400,000 leaves more than twice that. The card shows the most it can cost.
 */
export const CCTP_GAS_LIMIT = 400_000n;

export function createHyperliquidVenue(client, { wallet } = {}) {
  const info = hyperliquidInfo(client);
  const circle = createCircle({ fetch: wallet?.fetch ?? globalThis.fetch });
  const now = () => (wallet?.now ?? Date.now)();

  return {
    exchange: 'hyperliquid',
    label: LABEL,
    coin: 'USDC',

    /** Decision 16: a top-up is refused unless the wallet's balance mode is one fundkit reads. */
    async keyCheck() {
      const mode = await info.mode(wallet.address);
      const balance = await info.balance(wallet.address);
      if (!balance.readable) throw modeUnreadable(mode);
    },

    /** Decision 7: USDC on Arbitrum One only; decision 18 (e): from 2 USDC. */
    async networkStatus(network) {
      if (network.key !== 'arbitrum') {
        throw hold(
          'NETWORK_NOT_LISTED',
          `fundkit tops Hyperliquid up with USDC on Arbitrum One only, not on ${network.label}`,
        );
      }
      return {
        enabled: true,
        minimum: { known: true, value: MIN_AMOUNT, field: 'fundkit minimum for a CCTP top-up' },
        dust: null,
        contractUnconfirmed: false,
      };
    },

    async depositAddress() {
      return {
        address: wallet.address,
        memo: null,
        source:
          'the Hyperliquid wallet the signer derived from HYPERLIQUID_WALLET_PRIVATE_KEY (the HyperCore recipient of ' +
          'the CCTP deposit)',
        readAt: new Date(now()).toISOString(),
      };
    },

    /**
     * Decision 18 (d): the plan's route, from the Circle fee read before the card: the maximum fee (forwardFee.med of
     * the fast-transfer entry), the recipient and the amount credited at most. The amount must exceed the fee.
     */
    async planRoute({ amount, amountUnits }) {
      const fee = await circle.maxFee();
      if (BigInt(amountUnits) <= BigInt(fee.maxFeeUnits)) {
        throw hold(
          'CCTP_AMOUNT_NOT_ABOVE_FEE',
          `${amount} USDC does not exceed Circle's fee of ${fee.maxFee} USDC`,
        );
      }
      return {
        kind: 'cctp',
        contract: CCTP_EXTENSION,
        recipient: wallet.address,
        destinationDomain: HYPEREVM_DOMAIN,
        minFinalityThreshold: FAST_FINALITY,
        dex: DEX_PERPS,
        maxFee: fee.maxFee,
        maxFeeUnits: fee.maxFeeUnits,
        feeSource: fee.source,
        feeReadAt: new Date(now()).toISOString(),
        creditedAtMost: subtractDecimal(amount, fee.maxFee),
      };
    },

    /**
     * After the card: the Circle fee read again. A fee above the plan's maximum, or a refused fee entry, holds (nothing
     * is signed; the plan stays confirmable until it expires).
     */
    async recheckRoute(plan) {
      const fee = await circle.maxFee();
      if (compareDecimal(fee.maxFee, plan.route.maxFee) > 0) {
        throw hold(
          'CCTP_FEE_CHANGED',
          `Circle's fee is now ${fee.maxFee} USDC, above the plan's maximum fee of ${plan.route.maxFee} USDC`,
        );
      }
    },

    /** Decision 18 (g): the four proofs of the plan's deposit (src/cctp-proofs.mjs). */
    async proveCredit(plan, hash, { claimed, ownClaim }) {
      return proveCredit({
        hash,
        recipient: plan.route.recipient,
        amountUnits: plan.amountUnits,
        arbitrum: wallet.makeChain(NETWORKS.arbitrum),
        hyperEvm: wallet.makeChain(HYPEREVM),
        circle,
        ledger: (user, startTime, endTime) => info.ledger(user, startTime, endTime),
        claimed,
        ownClaim,
      });
    },

    /** Not used for a Hyperliquid plan: topup_status proves the credit with proveCredit. */
    async findDeposit() {
      throw hold('BAD_REQUEST', 'a Hyperliquid top-up is proved by its four CCTP proofs');
    },
  };
}

/** The fee of a credited deposit: the plan's amount minus the credited amount. */
export function creditFee(plan, credited) {
  return subtractDecimal(plan.amount, credited);
}
