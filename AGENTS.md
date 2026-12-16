# AGENTS.md

fundkit: an MCP server (Node.js >= 22, ES modules) that tops up the owner's Binance, Bybit, OKX, Gate, Bitget,
KuCoin, MEXC and WhiteBIT accounts with USDT from one EVM hot wallet, moves USDT between each exchange's
deposit and trading accounts (Phase B), and withdraws USDT from each exchange to the hot wallet (Phase C); since 0.3.0
also Hyperliquid (USDC, Arbitrum One, Circle CCTP) and Aster (USDT, two-step routes through the Aster wallet), each
with an exchange wallet of its own (spec "Hyperliquid and Aster in fundkit" v3).
README.md is the short overview; behaviour,
tools and codes are in [docs/reference.md](docs/reference.md), secrets in [docs/secrets.md](docs/secrets.md), the
owner's procedures in [docs/troubleshooting.md](docs/troubleshooting.md), and tests and dependencies in
[docs/development.md](docs/development.md).

## Commands

- Install: `npm ci`
- Test: `npm test` (`node --test`; integration tests need `anvil` from Foundry 1.10.1 on `PATH` or `ANVIL_BIN`;
  they fail, never skip, without it)
- Lint: `npx eslint .`; format: `npx prettier --check .` (Markdown is hand-wrapped, not formatted)
- Run: `node bin/fundkit.mjs mcp` (MCP over stdio); `node bin/fundkit.mjs inspect <planId | transferId | withdrawalId>` (read-only record report)

## Module boundaries

- `bin/fundkit.mjs`: CLI entry; `inspect <planId>` prints `src/inspect.mjs`'s report; `mcp` starts the stdio server and, on stdin end-of-file, closes the server
  (stopping the signer) and exits.
- `src/server.mjs`: creates the McpServer and registers the twelve tools; every dependency is injectable for tests.
- `src/transfers/`: Phase B. One adapter per exchange (`<exchange>.mjs`: mode detection, the deposit account's
  available USDT, the trading account's transferable USDT, send, resolve) over the same signed ccxt client as the
  venue, calling the exchange's raw endpoints (never ccxt `transfer()`), each with its doc sources in a header
  comment; `run.mjs` the shared order (lock, mode, limit, amount, journal, one call) and the outcome answers;
  `common.mjs` the amount and outcome rules; `record.mjs` transfer ids and record checks; `kucoin-ua.mjs` fundkit's
  own signing of KuCoin `/api/ua/v2`; `http.mjs` puts the HTTP status and the raw response body on a failed call's error (`errorBody` reads the body
  first: ccxt drops it when it matches an error by its message).
- `src/tools/transfer.mjs`: `exchange_balances`, `exchange_transfer`, `exchange_transfer_status`, and the hooks
  `topup_prepare` (`planThen`, for `thenToTrading`, on unless the caller passes `false`) and `topup_status`
  (`afterCredit`, the automatic transfer) call.
- `src/withdrawals/`: Phase C. One adapter per exchange (`<exchange>.mjs`: the network configuration read (enabled
  flag, fee, minimum, precision), the one withdraw call, the lookup by fundkit's id or a history match), each with
  its doc sources in a header comment, over the same signed ccxt client, reusing the transfer adapter's mode
  detection and deposit-account figure; `run.mjs` the shared order (prepare; after the card: expiry, fresh reads,
  address check, journal, one call) and the outcome answers, with the arrival read on chain; `common.mjs` the fee,
  precision and outcome rules and the history match without an id; `plan.mjs` the plan, its hash and the card text;
  `record.mjs` withdrawal ids and record checks; `index.mjs` the factory.
- `src/tools/withdraw.mjs`: `withdraw_prepare`, `withdraw_confirm`, `withdraw_status`, and the withdrawal
  `journalWarning`.
- `src/networks.mjs`: the network table (bsc, arbitrum) and RPC defaults. `src/amount.mjs`: exact decimals.
  `src/address.mjs`: recipient checks.
- `src/credentials/`: Doppler client, private-card steps, the in-memory credential session, the three
  credential tools. The MCP process never downloads from Doppler itself: the exchange credentials
  (`<EXCHANGE>_APIKEY`/`<EXCHANGE>_SECRET`, and `<EXCHANGE>_PASSWORD` for OKX, Bitget and KuCoin, only;
  `src/credentials/exchanges.mjs` is the registry) are downloaded and checked in an intake process
  (`intakeDoppler`, on connect and when an exchange's keys are not held), which returns only the accepted
  values and names each refused one (`DOPPLER_VALUE_REFUSED`), never its value; the accepted exchanges' keys
  are kept. `intake.mjs` (run by `intake-child.mjs`, started per card file by `intake-client.mjs`) is the only
  code that reads a card's file: it runs in its own short-lived process, checks the value's format on the raw
  bytes (a key or secret is one word of 8–512 visible ASCII characters, a passphrase 4–512, the token the Doppler
  Service Token shape), deletes the file only when it holds the card's value, and answers with the value or a
  refusal code. fundkit does not look for wallet secrets in credential values. Manual entry without a Doppler
  session first opens the Doppler Service Token card. Keys and the Doppler session live only as long as the MCP
  process.
- `src/venues/`: one module per exchange (deposit-side reads over an injected ccxt-like client; the slice-2
  modules call the exchange's raw endpoints, each with its doc sources in a header comment; the server's Bitget and
  KuCoin venues read the account mode first and use the unified-account endpoints in a UTA, `createVenue(..., {
  detectMode: true })`); `choose.mjs` picks the
  network; `wire.mjs` records the JSON type each response field had on the wire (installed by `ccxtClient`).
- `src/chain.mjs`: viem public client per network (reads, including the native-coin balance, one broadcast,
  receipts), no retries; `gasLimitFor` and `maxNetworkFee` are the fee strategy (estimate × 1.2, × maxFeePerGas or
  gasPrice).
- `src/signer/child.mjs`: the only process that holds a wallet key: the hot-wallet key (`HOT_WALLET_PRIVATE_KEY` from
  Doppler, with the optional `HOT_WALLET_EVM_ADDRESS`) and, when present, the Hyperliquid, Aster and Aster API wallet
  keys (`<EXCHANGE>_WALLET_PRIVATE_KEY`, `ASTER_API_WALLET_PRIVATE_KEY`, each with its optional address secret). It
  signs only what decision 5 of that spec allows (docs/reference.md, section "Hyperliquid and Aster"): ERC-20 USDT
  `transfer` on a configured chain (the Aster wallet only to the Aster vault or the hot wallet; the Hyperliquid wallet
  none), the CCTP deposit it builds itself (`src/cctp.mjs`), `withdraw3` to the hot wallet, the Aster withdrawal and the
  Aster request signatures of `src/aster.mjs` SIGNED_REQUESTS; nothing with a wallet whose address secret differs from
  its key (`WALLET_ADDRESS_MISMATCH`). Its ready message names the exchange wallets by address. `src/signer/client.mjs`
  spawns and talks to it.
- Hyperliquid: `src/hyperliquid.mjs` (the withdraw3 action), `src/venues/hyperliquid-info.mjs` (info reads by address,
  the one exchange POST), `src/venues/hyperliquid.mjs` (top-up: the Circle fee and the route), `src/cctp.mjs` (the
  addresses and the deposit call, read back by `depositProblems`), `src/circle.mjs` (the Circle API), `src/cctp-proofs.mjs`
  (the four proofs of a credit), `src/transfers/hyperliquid.mjs` (balances; no transfer needed),
  `src/withdrawals/hyperliquid.mjs`.
- Aster: `src/aster.mjs` (vaults, typed data, the signed requests), `src/venues/aster-api.mjs` (signed requests sent with
  ccxt as the HTTP client; its documented refusal codes), `src/venues/aster.mjs` (top-up: the two steps and the
  credit), `src/transfers/aster.mjs`, `src/withdrawals/aster.mjs`. `src/wallet-transfer.mjs`: step 2 of an Aster route,
  one transfer from the Aster wallet with its own nonce reservation, journal and single broadcast.
- `src/inspect.mjs`: `fundkit inspect <planId>` (and a transfer or withdrawal id), a read-only report of one record for the owner (opens the
  journal with `readOnly`: creates no directory; signed bytes only for an intact record; for a damaged one the
  same `possiblySent`, `verified`, damage and journaled hash as `topup_status`).
- `src/plan.mjs` (plan, canonical hash, expiry), `src/record.mjs` (whether a journal record is intact; for a
  damaged one, every failed check, the fields that passed and the hash as journaled), `src/journal.mjs` (atomic, fsynced journal, a per-plan lock
  and a per-wallet-and-chain lock, both exclusive between processes), `src/card.mjs` (the elicitation card; it waits until the plan expires,
  and logs one line when the card request is sent and one when the wait ends), `src/tools/topup.mjs` (the three
  top-up tools; prepare reads the USDT balance, the network fee and the native-coin balance, and puts
  `hotWalletGas` in the plan).
- `tests/lock-worker.mjs` and `tests/confirm-worker.mjs` are child processes started by `tests/lock.test.mjs`
  and `tests/wallet-nonce.test.mjs`, not test files.

## Rules

- The hot-wallet key must never reach the MCP process, a tool result, a log line, an error or an MCP message.
  `tests/leak.test.mjs` sweeps for it; keep it passing and extend it with every new tool or path. The MCP process
  never opens a private card's file; only the intake process does (`tests/intake.test.mjs`).
- A plan's signed transaction is journaled (whole buffer written, fsync, rename, read back and inspected) before
  its broadcast and never signed or sent again; a failed save or check means no broadcast. The nonce is
  journaled first (`nonceReservation`, bound to plan id and hash) and must equal the signed transaction's. The
  broadcast outcome is saved only over the exact signed record this confirm wrote; a changed record is left as is. Once it is
  journaled, never answer "nothing sent": anything but an accepted broadcast is `unknown` with the hash. That
  holds for `topup_status` without exchange credentials or with a failed read too (`unavailable`).
- `src/record.mjs` decides what a journal record can be trusted for. Only an intact `prepared`/`refused` record
  is ever "nothing sent"; every other record (unreadable, truncated, failing a check, unknown state) is
  `PLAN_CORRUPT`, possibly sent (decision 13, spec v5). A damaged record (or any other `.json` file in `plans/`)
  blocks only its own plan: never signed or sent again; it contributes nothing to other plans' nonces, and every
  `topup_prepare`/`topup_confirm`/`topup_status` result carries `journalWarning` listing it. There is no global
  or per-wallet halt. Never take a wallet, chain or nonce decision from data that failed a check; such values
  appear only under `unverified`. Its recorded hashes are used only to refuse an identical transaction for
  another plan (`DUPLICATE_TRANSACTION`). Read journal files
  only through `Journal#read`/`Journal#list` and `inspectRecord`. After the card, re-read the record under the
  plan lock on every branch and never overwrite a record that is no longer this plan's intact `prepared` one.
- Before the signer call, in this order: the nonce reservation is saved (durable), then this plan's own record is
  read again (damaged or changed: not signed), then the expiry check, then the native-coin balance is read again
  and compared with the fee of the transaction about to be signed (`INSUFFICIENT_GAS`: not signed, reservation
  cleared), then the expiry check again, then the signer call, with nothing awaited between that last expiry check
  and the call (`tests/sign-order.test.mjs`). Expiry is also checked after every read, wait and estimate.
- Exchange amounts (minimum, dust, credited amount) come only from decimal strings that were JSON strings on the
  wire (`src/venues/wire.mjs`); never convert a number. An unreadable deposit-enable flag holds; only the
  documented disabled value skips a network.
- Every other exchange field fundkit decides on (flags, contract, status codes, retCode) is checked against its
  documented JSON type on the wire with `typeProblem`/`requireType` in `src/venues/common.mjs`; every list read
  goes through `rowsOf` (a missing or malformed list is `BAD_RESPONSE`, never empty).
- A broadcast is `sent` only when the node answers with the transaction's own hash; `failed` only for a reverted
  receipt whose `transactionHash` is the journaled hash, with a completed exchange history search (not
  `HISTORY_INCOMPLETE`) that lists no matching record. Never say that no USDT moved.
- Integer-documented exchange codes are a JSON number with integer syntax on the wire (`wireIntegerSyntax`) or
  a JSON string of decimal digits (Bybit V5 sends documented integers as strings); read their value with
  `integerOf`, never `String()`/`Number()`. A transaction in a block
  without a receipt from this node is "mined, outcome unknown", never "not mined".
- A card whose `topup_confirm` request is cancelled (its abort signal) before the answer is unanswered.
- Nonces: hold the wallet+chain lock from the nonce choice through the broadcast attempt, and never sign while
  another plan's intact journaled transaction on that wallet and chain has an unused nonce. No two intact records
  hold the same `nonceReservation`: a confirm that ends without a journaled signed transaction clears its own, and
  nonce selection (under the wallet+chain lock and that plan's lock) clears another pre-signing record's first.
- No test may contact a real exchange, Doppler or a public RPC; use the fakes in `tests/`, or the real pinned
  ccxt client on a local transport (`tests/wired.mjs`).
- An API passphrase is a secret like the key and the secret: never in a result, log, error or message
  (`tests/leak-passphrase.test.mjs`).
- Transfers (Phase B): every transfer is journaled in `transfers/` (`Journal#saveTransfer`, the same atomic,
  fsynced write) before its one exchange call, under the exchange's transfer lock, and is never sent again;
  `exchange_transfer_status` only reads. Transfer and plan records never appear in each other's `journalWarning`.
  The amount never exceeds the figure read just before the call (`TRANSFER_EXCEEDS_AVAILABLE`); amounts only from
  decimal JSON strings, except KuCoin's futures `maxWithdrawAmount` and MEXC's futures `availableBalance` and
  `cashBalance` (MEXC's transferable figure is the smaller of the two), each read exactly from its JSON-number text
  on the wire in plain decimal or exponent syntax (`4.6E-9` is `0.0000000046`), converted by exact decimal string
  arithmetic and never through a JS number (`exactWireDecimal`, `numberTextDecimal`, `wireNumberText`); a negative
  value, a missing value or any other syntax is a hold and nothing is moved. `to_trading` reads only the
  deposit-side figure, `to_deposit` and `"max"` toward the deposit account only the trading-side figure;
  `exchange_balances` returns the mode, the accounts and every figure it could read, and names an unreadable one
  with its code. An unreadable or unlisted account mode is `ACCOUNT_MODE_UNKNOWN`, and a failed mode read names the
  exchange's own error code next to its text (`modeReadFailure`).
  Outcomes: `done` only on documented evidence, `pending` only on a documented pending status, `refused` only on a
  documented refusal code (and only then "nothing was moved"); anything else is `unknown` and never says that
  nothing moved. A plan with `thenToTrading` gets at most one transfer, `tr-` + the plan id's hex, created under the
  plan lock on the final credit only; a plan journaled without it (the default was `false` before) gets none. Its
  source: Binance the deposit record's `walletType` wallet; KuCoin Classic the account the address's `to` named at
  prepare (case-insensitive `MAIN` or `TRADE`; `CONTRACT` needs none; anything else `TRANSFER_SOURCE_UNKNOWN`,
  journaled, nothing sent; KuCoin documents `main`/`trade`, `CONTRACT` (Arbitrum) and `TRADE` (BSC) were observed
  live on 2026-12-13). While Binance's deposit status is 6 (credited, not unlocked: the venue's non-enumerable
  `locked`), `topup_status` answers `credited` with `depositLocked` and `then.status` `waitingUnlock`: nothing is
  sent or journaled until status 1 (a transfer sent at status 6 got the undocumented `331020` once). A Binance
  transfer code `CODES` does not list is `unknown` and quotes Binance's `msg` (a JSON string) in `exchangeText`.
  `exchange_transfer`'s `from: "spot"` is KuCoin Classic `to_trading` only (`TRADE` → `CONTRACT`, limited by
  `TRADE`'s `available`, resolved on the `TRADE` ledger rows); anywhere else `TRANSFER_SOURCE_UNSUPPORTED`, nothing
  sent. Every new tool or path is added to `tests/leak.test.mjs`.
- Withdrawals (Phase C): no tool takes an address; the destination is the signer's address (EIP-55), recorded in the
  plan and compared with the signer's current address just before the send (`HOT_WALLET_CHANGED`). The amount is
  what arrives. Three fee modes (`feeMode`): `on_top`, Bybit `feeType=0`, OKX `amt`, KuCoin `feeDeductType=EXTERNAL`,
  WhiteBIT `/withdraw-pay` put the fee on top and fundkit sends `amount`; `deducted`, Binance, MEXC and Bitget take
  the fee from the amount sent (observed live 2026-12-12), so fundkit sends `amount + fee` (the plan's `debit`,
  `amountSent` in `src/withdrawals/plan.mjs`), decides the minimum and the precision on that figure (the amount itself
  keeps at most the token's decimals) and holds on any fee change after the card; `unverified`, Gate documents no fee
  mode, so the amount is sent unchanged and the plan and the card say so. A record journaled with `unverified` by an
  earlier build (Binance, MEXC, Bitget) keeps its own fee mode and sends its amount unchanged; Bitget's record fee
  (`"-0.01"`) is reported without its leading minus, by string handling only; never add, rename or reformat a plan
  field (the plan hash covers every field). The available USDT must cover `amount + fee`. The fee is one fixed
  readable figure (every percentage or extra part absent, empty or zero), else `WITHDRAW_FEE_UNREADABLE`. After the card's approval,
  in this order: the expiry check; a fresh read of the enabled flag, the fee (`WITHDRAW_FEE_CHANGED` above the
  plan's, or any change in fee mode `deducted`) and the available USDT; the address check; the journal write (`Journal#saveWithdrawal`, `withdrawals/`);
  one call to the exchange, under the exchange's withdrawal lock. A journaled withdrawal is never sent again;
  `withdraw_status` only reads. `refused` only on a documented refusal code (and only then, or on a hold, "Nothing
  was withdrawn"); `pending` only on a documented in-progress status, or on the exchange's success before the arrival
  is confirmed on chain (a pending record stays pending while the exchange's read fails or its history does not list
  the withdrawal yet, and the answer then names that latest check's redacted reason: `lastCheck`, `lastCheckResult`);
  `failed` only on a documented final failure; `arrived` only on the exchange's success and a
  succeeded transaction with that hash holding a USDT `Transfer` from the plan's contract to the hot wallet (amount
  from the chain); everything else is `unknown`. A transaction id that is not a 32-byte hash is no hash. Every
  exchange text in a result or a record passes the session's redaction (`safely` in `src/withdrawals/run.mjs`).
  Bybit's record read by `withdrawID` is one request (its `nextPageCursor` is not followed); the history read ends on
  an empty or repeated cursor or a page with no new row; rows with one `withdrawId` count once, and two that differ in
  status, amount, chain, address or transaction id are `unknown`. Gate's parameter labels (`INVALID_PARAM_VALUE`,
  `INVALID_ARGUMENT`, `INVALID_REQUEST_BODY`, `MISSING_REQUIRED_PARAM`, `BAD_REQUEST`, `INVALID_PROTOCOL`) with HTTP
  400 (`error.httpStatus`) are `refused` and quote Gate's `message`; with another status they stay `unknown`.
  WhiteBIT's history id field is `unique_id` or `uniqueId` (its own sources disagree; docs/reference.md, section
  "Withdrawals to the hot wallet"): a row matches by either; the read with the documented `unique_id` filter is
  followed, when it lists no row with the id, by one read without an id filter; no request carries `uniqueId`.
  Withdrawal and plan or transfer records never appear in each other's `journalWarning`. Every new withdrawal path is
  added to `tests/leak.test.mjs`. The owner's live check of 2026-12-12
  (docs/reference.md, section "Withdrawals to the hot wallet"): verified live to `arrived` on OKX and KuCoin
  (earlier builds), WhiteBIT (fee on top), MEXC and Binance (`deducted`) and Bitget (Classic, spot, BEP20, with the amount sent unchanged: 5 debited, 4.99 arrived;
  `deducted` and a UTA account not verified live); Bybit (unified, `FUND`, BSC) accepted, fee on top (10 requested,
  10.15 debited), its status reading to `arrived` not verified live; Gate (spot, BSC) not verified live
  (`ADDRESS_NOT_USED`, then `INVALID_PARAM_VALUE`, nothing debited). Bybit and Bitget refused while the address-book
  entry was lowercase and accepted the mixed-case (EIP-55) form fundkit sends (Bybit documents the address as case
  sensitive; for Bitget observed, not documented); the owner saves the address exactly as fundkit reports it.
- Hyperliquid and Aster (spec "Hyperliquid and Aster in fundkit" v3): an exchange-wallet key is a secret like the hot-wallet
  key (`tests/leak.test.mjs` sweeps for all four keys); no card ever asks for a wallet key. Aster needs two keys: only the
  key of its API wallet, which the owner creates and approves on the Aster site, signs Aster V3 requests (Aster answers any
  other signer -1000, `No agent found`); without it every Aster call is `CREDENTIALS_NEEDED` before anything is planned,
  signed or sent, and a top-up reads the Aster balance once before its card (-1000 refuses the plan, -5050, no deposit yet,
  does not). A Hyperliquid top-up is one
  CCTP transaction under every rule of a top-up above; `credited` only when the four proofs of `src/cctp-proofs.mjs`
  agree and its ledger entry is journaled as the plan's (`hyperCore`); fundkit never relays a CCTP message. A step 2 of
  an Aster route (`step2` of the plan or withdrawal record) follows the same rules as a hot-wallet transaction: the Aster
  wallet's lock for the chain, a nonce above every other journaled Aster-wallet transaction (top-ups and withdrawals) and
  never while one is unmined, the reservation journaled before signing, the signed transaction journaled and read back
  before its one broadcast, never sent again; it is signed only after step 1's arrival is proved on chain. The Aster
  wallet's native coin is checked before step 1.
- Pin dependencies exactly.
- README.md stays at most 150 lines; reference material goes to `docs/`. Code points to a documentation section as
  `docs/<file>.md, section "<heading>"`; `tests/docs-links.test.mjs` checks those pointers and every relative link
  and anchor in README.md, AGENTS.md and `docs/`.
