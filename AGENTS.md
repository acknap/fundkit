# AGENTS.md

fundkit: an MCP server (Node.js >= 22, ES modules) that tops up the owner's Binance and Bybit accounts with
USDT from one EVM hot wallet. See README.md for behaviour, secrets and tools.

## Commands

- Install: `npm ci`
- Test: `npm test` (`node --test`; integration tests need `anvil` from Foundry 1.10.1 on `PATH` or `ANVIL_BIN`;
  they fail, never skip, without it)
- Lint: `npx eslint .`; format: `npx prettier --check .` (Markdown is hand-wrapped, not formatted)
- Run: `node bin/fundkit.mjs mcp` (MCP over stdio)

## Module boundaries

- `bin/fundkit.mjs`: CLI entry; `mcp` starts the stdio server and, on stdin end-of-file, closes the server
  (stopping the signer) and exits.
- `src/server.mjs`: creates the McpServer and registers the six tools; every dependency is injectable for tests.
- `src/networks.mjs`: the network table (bsc, arbitrum) and RPC defaults. `src/amount.mjs`: exact decimals.
  `src/address.mjs`: recipient checks.
- `src/credentials/`: Doppler client, private-card steps, the in-memory credential session, the three
  credential tools. The MCP process reads only `<EXCHANGE>_APIKEY`/`<EXCHANGE>_SECRET` from Doppler.
  `intake.mjs` (run by `intake-child.mjs`, started per card file by `intake-client.mjs`) is the only code that
  reads a card's file: it runs in its own short-lived process, refuses wallet secrets on the raw bytes, deletes
  the file only when it holds the card's value, and answers with the value or a refusal code.
- `src/venues/`: Binance and Bybit deposit-side reads over an injected ccxt-like client; `choose.mjs` picks the
  network.
- `src/chain.mjs`: viem public client per network (reads, one broadcast, receipts), no retries.
- `src/signer/child.mjs`: the only process that holds the hot-wallet key (from Doppler); signs only ERC-20
  `transfer` on a configured chain id and token. `src/signer/client.mjs` spawns and talks to it.
- `src/plan.mjs` (plan, canonical hash, expiry), `src/record.mjs` (whether a journal record is intact, and what
  can be recovered from a damaged one), `src/journal.mjs` (atomic, fsynced journal, a per-plan lock
  and a per-wallet-and-chain lock, both exclusive between processes), `src/card.mjs` (the elicitation card; it waits until the plan expires),
  `src/tools/topup.mjs` (the three top-up tools).
- `tests/lock-worker.mjs` and `tests/confirm-worker.mjs` are child processes started by `tests/lock.test.mjs`
  and `tests/wallet-nonce.test.mjs`, not test files.

## Rules

- The hot-wallet key must never reach the MCP process, a tool result, a log line, an error or an MCP message.
  `tests/leak.test.mjs` sweeps for it; keep it passing and extend it with every new tool or path. The MCP process
  never opens a private card's file; only the intake process does (`tests/intake.test.mjs`).
- A plan's signed transaction is journaled (fsync) before its broadcast and never signed or sent again. Once it is
  journaled, never answer "nothing sent": anything but an accepted broadcast is `unknown` with the hash. That
  holds for `topup_status` without exchange credentials or with a failed read too (`unavailable`).
- `src/record.mjs` decides what a journal record can be trusted for. Only an intact `prepared`/`refused` record
  is ever "nothing sent"; every other record (unreadable, truncated, failing a check, unknown state) is
  `PLAN_CORRUPT`, possibly sent, and holds signing on the wallet and chain it can be attributed to (all of them
  when it cannot be). Read journal files only through `Journal#read`/`Journal#list` and `inspectRecord`.
- Check plan expiry immediately before calling the signer (after every read, wait and estimate).
- Exchange amounts used in comparisons come only from decimal strings in the response; never convert a number.
- Nonces: hold the wallet+chain lock from the nonce choice through the broadcast attempt, and never sign while
  another plan's journaled transaction on that wallet and chain has an unused nonce.
- No test may contact a real exchange, Doppler or a public RPC; use the fakes in `tests/`.
- Pin dependencies exactly.
