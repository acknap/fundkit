// The fakes behind tests/fixtures/base-records: the same inputs for the base-branch generator and for
// tests/base-records.test.mjs. Nothing here contacts a network.

/** anvil's default account 0 (the repository's test key; never a real wallet). */
export const TEST_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
/** The fixed clock of the fixtures: 2026-12-10T12:00:00.000Z. */
export const BASE_NOW = Date.parse('2026-12-10T12:00:00.000Z');

/** createTopupTools options: a credited Binance deposit and a successful receipt for `hash`. */
export function fakeTopupWorld({ journal, plan, hash }) {
  const keys = {
    apiKey: 'binanceTestApiKey0123456789',
    secret: 'binanceTestSecret0123456789',
    source: 'doppler',
  };
  return {
    server: null,
    credentials: {
      keysFor: async () => ({ ...keys }),
      values: () => [keys.apiKey, keys.secret],
      refusal: () => null,
      lastProblem: null,
      ensureSigner: async () => null,
      hasDoppler: () => true,
    },
    journal,
    makeVenue: async () => ({
      label: 'Binance',
      findDeposit: async () => ({
        status: 'credited',
        amount: plan.amount,
        exchangeStatus: { field: 'status', value: 1, text: 'success' },
        creditedTo: 'MAIN',
      }),
    }),
    makeChain: () => ({
      receipt: async (txHash) => ({
        transactionHash: txHash ?? hash,
        status: 'success',
        blockNumber: 1234n,
        logs: [],
      }),
    }),
    now: () => BASE_NOW + 120_000,
    log: () => {},
    planThen: null,
    afterCredit: async () => ({
      status: 'fixture',
      note: 'the automatic transfer is not part of this fixture',
    }),
  };
}
