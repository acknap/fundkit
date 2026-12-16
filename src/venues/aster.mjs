// Aster as a top-up destination (spec "Hyperliquid and Aster in fundkit" v2, decisions 6, 7, 10 to 13 and 22): USDT on
// BNB Smart Chain or Arbitrum One in two transfers on one network: step 1 from the hot wallet to the Aster wallet (the
// plan's "deposit address", derived by the signer from its key), step 2 from the Aster wallet to the Aster vault of the
// network (src/aster.mjs ASTER_VAULTS), signed only after step 1's receipt shows the USDT arrived. The credit is read in
// the deposit-withdraw history: the DEPOSIT entry whose txHash is step 2's hash.

import { formatUnits } from '../amount.mjs';
import { ASTER_VAULTS } from '../aster.mjs';
import { gasLimitFor, maxNetworkFee, NATIVE_DECIMALS } from '../chain.mjs';
import { hold } from '../errors.mjs';
import { asterCode } from '../transfers/aster.mjs';
import { asterApi, BEFORE_DEPOSIT_CODE, NOT_APPROVED_CODE } from './aster-api.mjs';
import { COIN, DECIMAL, rowsOf, sameHash, typeProblem } from './common.mjs';
import { tracksWireTypes } from './wire.mjs';

const LABEL = 'Aster';

/** Decision 22: the DEPOSIT entry's state. */
const STATES = Object.freeze({ SUCCESS: 'credited', PROCESSING: 'pending', FAILED: 'held' });

/** Decision 11: the most step 2's network fee can be, and the Aster wallet's native coin against it. */
export async function stepTwoGas(chain, network, { from, wallet, vault, amountUnits, token }) {
  const fees = await chain.fees();
  let estimate;
  try {
    // The Aster wallet holds no USDT before step 1, so the estimate is of the same transfer from the hot wallet.
    estimate = await chain.estimateTransferGas({ from, to: vault, amountUnits, token });
  } catch (error) {
    throw hold(
      'GAS_ESTIMATE_FAILED',
      `the network fee estimate of step 2 failed (${error?.shortMessage ?? error?.message ?? 'error'})`,
    );
  }
  const maxFee = maxNetworkFee(gasLimitFor(estimate), fees);
  const native = await chain.nativeBalance(wallet);
  if (native < maxFee) {
    throw hold(
      'INSUFFICIENT_GAS',
      `the Aster wallet ${wallet} holds ${formatUnits(native, NATIVE_DECIMALS)} ${network.nativeSymbol} on ${network.label}, ` +
        `less than the network fee of up to ${formatUnits(maxFee, NATIVE_DECIMALS)} ${network.nativeSymbol} its step needs ` +
        `(paid in ${network.nativeSymbol} by the Aster wallet). Nothing was sent. Send ${network.nativeSymbol} to the Aster ` +
        'wallet and prepare again.',
    );
  }
  return {
    symbol: network.nativeSymbol,
    balance: formatUnits(native, NATIVE_DECIMALS),
    estimatedFee: formatUnits(maxFee, NATIVE_DECIMALS),
    enough: true,
  };
}

export function createAsterVenue(client, { wallet } = {}) {
  const tracked = tracksWireTypes(client);
  const api = asterApi(client, wallet);
  const now = () => (wallet?.now ?? Date.now)();

  return {
    exchange: 'aster',
    label: LABEL,
    coin: COIN,

    /**
     * Decision 22: one signed balance read before the card, so that no transfer goes out for an account whose credit
     * fundkit could not read: code -1000 (the account did not approve the API wallet) refuses the plan; code -5050 (no
     * deposit yet) does not; any other failed answer refuses it as an exchange error.
     */
    async keyCheck() {
      let answer;
      try {
        answer = await api.request('GET', '/fapi/v3/balance');
      } catch (error) {
        const code = asterCode(error);
        if (code === BEFORE_DEPOSIT_CODE) return;
        if (code !== NOT_APPROVED_CODE) throw error;
        throw hold(
          'ASTER_API_WALLET_NOT_APPROVED',
          `the Aster API wallet ${wallet.apiWallet} is not approved for the account ${wallet.address} (Aster answered ` +
            'with code -1000, "No agent found"). Nothing was sent. Approve this API wallet on the Aster site, with the ' +
            'withdrawal permission, or put the key of an approved one in Doppler (ASTER_API_WALLET_PRIVATE_KEY), then ' +
            'prepare the top-up again.',
        );
      }
      rowsOf(answer, 'the Aster perpetual balances');
    },

    /** Decision 7: USDT on BNB Smart Chain and Arbitrum One; Aster publishes no deposit minimum fundkit reads. */
    async networkStatus(network) {
      if (!ASTER_VAULTS[network.chainId]) {
        throw hold('NETWORK_NOT_LISTED', `fundkit tops Aster up on BNB Smart Chain and Arbitrum One only`);
      }
      return {
        enabled: true,
        minimum: { known: false, field: 'Aster publishes no deposit minimum for its vault' },
        dust: null,
        contractUnconfirmed: false,
      };
    },

    async depositAddress() {
      return {
        address: wallet.address,
        memo: null,
        source:
          'the Aster wallet the signer derived from ASTER_WALLET_PRIVATE_KEY (step 1 pays it; step 2 pays the Aster vault)',
        readAt: new Date(now()).toISOString(),
      };
    },

    /** Decisions 10 and 11: both steps, both recipients, and step 2's fee against the Aster wallet's native coin. */
    async planRoute({ network, token, amountUnits, chain, hotWallet }) {
      const vault = ASTER_VAULTS[network.chainId];
      const walletGas = await stepTwoGas(chain, network, {
        from: hotWallet,
        wallet: wallet.address,
        vault,
        amountUnits,
        token,
      });
      return { kind: 'aster', wallet: wallet.address, vault, walletGas };
    },

    /** Decision 11, read again just before step 1 is signed: the Aster wallet still covers step 2's fee. */
    async recheckRoute(plan, { chain }) {
      await stepTwoGas(chain, chain.network, {
        from: plan.hotWallet,
        wallet: plan.route.wallet,
        vault: plan.route.vault,
        amountUnits: BigInt(plan.amountUnits),
        token: plan.token,
      });
    },

    /**
     * Decision 22: the DEPOSIT entry of the deposit-withdraw history whose txHash is step 2's hash: credited
     * (SUCCESS), pending (PROCESSING), held (FAILED), any other state unknown; null when none is listed. Two entries
     * with the hash are unknown.
     */
    async findStepTwo(hash) {
      const rows = rowsOf(
        await api.request('POST', '/fapi/v3/aster/deposit-withdraw-history'),
        'the Aster deposit-withdraw history',
      );
      const own = rows.filter(
        (row) => row?.type === 'DEPOSIT' && typeof row.txHash === 'string' && sameHash(row.txHash, hash),
      );
      if (own.length === 0) return null;
      if (own.length > 1) {
        return { status: 'unknown', reason: `the Aster history lists ${own.length} deposits with this hash` };
      }
      const [row] = own;
      const problem = typeProblem(row, 'state', 'string', { tracked });
      const status = !problem && Object.hasOwn(STATES, row.state) ? STATES[row.state] : 'unknown';
      return {
        status,
        exchangeStatus: {
          field: 'state',
          value: problem ? null : row.state,
          text: problem ? `state ${problem}` : row.state,
        },
        account: row.accountType === 'spot' || row.accountType === 'perp' ? row.accountType : null,
        amount: typeof row.amount === 'string' && DECIMAL.test(row.amount) ? row.amount : null,
        ...(row.id !== undefined ? { id: String(row.id) } : {}),
      };
    },

    async findDeposit() {
      throw hold('BAD_REQUEST', 'an Aster top-up is followed by its step 2 (topup_status)');
    },
  };
}
