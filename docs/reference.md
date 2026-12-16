# fundkit reference

Everything the [README](../README.md) leaves out: what each tool returns, the network fee, the confirmation
card, how fundkit sends exactly once, the exchanges' fields and statuses, withdrawals, and every hold and refusal
code. The
owner's procedures are in [Troubleshooting](troubleshooting.md), the secrets in [Secrets](secrets.md).

- [Support](#support) · [Networks](#networks) · [Tools](#tools) · [Network fee](#network-fee) ·
  [The confirmation card](#the-confirmation-card)
- [Exactly once](#exactly-once) · [One confirm at a time](#one-confirm-at-a-time) ·
  [One transaction per nonce](#one-transaction-per-nonce) · [Damaged journal records](#damaged-journal-records)
- [Exchange deposit status mapping](#exchange-deposit-status-mapping) · [Slice 2 exchanges](#slice-2-exchanges) ·
  [Exchange field types](#exchange-field-types) · [Deposit lookup](#deposit-lookup) ·
  [Deposit lookup (slice 2)](#deposit-lookup-slice-2)
- [Transfers between accounts](#transfers-between-accounts) ·
  [Withdrawals to the hot wallet](#withdrawals-to-the-hot-wallet) · [Hyperliquid and Aster](#hyperliquid-and-aster) ·
  [Hold and refusal codes](#hold-and-refusal-codes) · [Environment](#environment)

## Support

Status per exchange and network. "supported": works in this release; "no": the exchange has no USDT on that
network. Withdrawals (Phase C), as the owner's live check of 2026-12-12 found them: verified live to `arrived` on OKX,
KuCoin, WhiteBIT, MEXC, Binance and Bitget (Bitget with the amount sent unchanged; its fee mode `deducted` is not
verified live); Bybit accepted a withdrawal, but reading it to `arrived` is not verified live; Gate is not verified
live. The details, with the networks and modes checked: [Withdrawals to the hot
wallet](#withdrawals-to-the-hot-wallet).

| Exchange | Network | Deposit (Phase A) | Withdrawal (Phase C) |
| --- | --- | --- | --- |
| Binance | BSC (BEP20) | supported | supported |
| Binance | Arbitrum One | supported | supported |
| Bybit | BSC (BEP20) | supported | supported |
| Bybit | Arbitrum One | supported | supported |
| OKX | BSC (BEP20) | no | no |
| OKX | Arbitrum One | supported | supported |
| Gate | BSC (BEP20) | supported | supported |
| Gate | Arbitrum One | supported | supported |
| Bitget | BSC (BEP20) | supported | supported |
| Bitget | Arbitrum One | supported | supported |
| KuCoin | BSC (BEP20) | supported | supported |
| KuCoin | Arbitrum One | supported | supported |
| MEXC | BSC (BEP20) | supported | supported |
| MEXC | Arbitrum One | supported | supported |
| WhiteBIT | BSC (BEP20) | supported | supported |
| WhiteBIT | Arbitrum One | supported | supported |
| Aster | BSC (BEP20) | supported, two steps | supported, two steps |
| Aster | Arbitrum One | supported, two steps | supported, two steps |
| Hyperliquid | BSC (BEP20) | no | no |
| Hyperliquid | Arbitrum One | USDC, one Circle CCTP transaction | USDC, one withdraw3 |

Hyperliquid and Aster (0.3.0) are not live-verified yet; their owner checks are listed in the pull request that added
them. How they work: [Hyperliquid and Aster](#hyperliquid-and-aster).

Bitget and KuCoin: Classic and unified (UTA) accounts (UTA top-ups are not live-verified). No sub-accounts.
Transfers between each exchange's deposit and trading accounts (Phase B): [Transfers between
accounts](#transfers-between-accounts). Withdrawals to the hot wallet (Phase C): [Withdrawals to the hot
wallet](#withdrawals-to-the-hot-wallet).

Only USDT, and USDC for Hyperliquid: the owner counts 1 USDC as 1 USDT, and fundkit shows every amount in its own
coin (a Hyperliquid plan, card, record and result names USDC; `exchange_balances` gives `availableUSDC` and
`transferableUSDC` for Hyperliquid). fundkit never converts one into the other. No TRON, TON or Solana; no automatic gas top-up (the hot wallet must hold some BNB or ETH for the
network fee; the plan shows it, see [Network fee](#network-fee)); no spending limits; nothing is ever sent or
withdrawn without your approval on the card.

## Networks

Without a named network, fundkit uses the first network in this order whose USDT deposit is enabled on the
destination account (a live read). You may name one (`bsc` or `arbitrum`).

| Order | Key | Chain id | USDT contract | Decimals | Default RPC (override) |
| --- | --- | --- | --- | --- | --- |
| 1 | `bsc` | 56 | `0x55d398326f99059fF775485246999027B3197955` | 18 | `https://bsc-dataseed.bnbchain.org` (`FUNDKIT_RPC_BSC`) |
| 2 | `arbitrum` | 42161 | `0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9` | 6 | `https://arb1.arbitrum.io/rpc` (`FUNDKIT_RPC_ARBITRUM`) |

Hyperliquid uses USDC on `arbitrum` only: `0xaf88d065e77c8cC2239327C5EDb3A432268e5831`, 6 decimals. HyperEVM (chain
999) is read only, for the proofs of a Hyperliquid top-up: `https://rpc.hyperliquid.xyz/evm` (`FUNDKIT_RPC_HYPEREVM`).
Aster's ids are the chain ids `56` / `42161`; Hyperliquid's are none / `Arbitrum`.

Exchange network ids (BSC / Arbitrum One): Binance `BSC` / `ARBITRUM`, Bybit `BSC` / `ARBI` (ccxt 4.5.95); OKX
none / `USDT-Arbitrum One` (OKX lists no USDT on BSC, so the default choice is Arbitrum One); Gate `BSC` /
`ARBEVM`; Bitget `BEP20` / `ArbitrumOne`; KuCoin `bsc` / `arbitrum`; MEXC `netWork` `BSC` / `ARB` (the address row
is matched by the network name of that currency-config row); WhiteBIT `BEP20` / `ARBITRUM`. Before every send
fundkit reads the token's `decimals()` on-chain and holds if it differs from this table.

## Tools

| Tool | Arguments | Result |
| --- | --- | --- |
| `topup_prepare` | `exchange` (`binance`, `bybit`, `okx`, `gate`, `bitget`, `kucoin`, `mexc` or `whitebit`), `amount` (exact decimal string, e.g. `"2"`), `network?` (`bsc`/`arbitrum`), `thenToTrading?` (default `true`: the automatic transfer after the credit; `false`: none; see [After a top-up](#after-a-top-up)) | a plan: plan id, hot-wallet address, exchange, network and chain id, token contract, deposit address with its source and UTC read time, amount, hot-wallet USDT balance on the plan's network only (`hotWalletBalance`, with `hotWalletBalanceNetwork` naming the network key; the card shows `Hot-wallet USDT balance on BNB Smart Chain (BEP20): 5 USDT`), the hot wallet's native coin and the network fee on that network (`hotWalletGas`, see [Network fee](#network-fee)), deposit minimum (or `Destination deposit minimum unknown.`; a published minimum of zero reads `no minimum above zero published (<field>: 0)`), the Binance `depositDust` threshold when published, `tokenContractNote` (`Token contract not confirmed by <Exchange>.`, also on the card) when the exchange publishes no USDT contract for the network, expiry (15 minutes), plan hash; or a hold with its code and reason |
| `topup_confirm` | `planId` | opens exactly one confirmation card with every plan field; the card waits for the owner until the plan expires. Only on approval: checks the expiry, re-reads the deposit address (it must be identical), checks decimals and balance, reads the native coin again against the fee it signs with (`INSUFFICIENT_GAS`), signs, journals the signed transaction, broadcasts it once. Call it alone, never in the same batch as other tool calls (see [The confirmation card](#the-confirmation-card)). Returns `status: "sent"`, the transaction hash and an explorer link. A repeated confirm returns the first hash and sends nothing |
| `topup_status` | `planId` | the on-chain receipt (read by hash for every journaled transaction) and the exchange's deposit record matched by transaction hash: `pending`, `credited` (with `amount`, or `amount: null` and `amountUnavailable` when the exchange's amount is missing or not a decimal string; for a Binance deposit at status 6 also `depositLocked: true` and a `message` that Binance has not unlocked it yet), `held` (with the exchange's own status text; also when the exchange rejected or rolled back the deposit), `failed` (only when the receipt's status is explicitly reverted and the exchange lists no deposit with the hash), or `unknown` (no receipt, or a receipt without a recognisable status, on this RPC node and no deposit record at the exchange; a reverted receipt that the exchange contradicts or that could not be checked against the exchange; the answer points to the explorer link); with a plan's `thenToTrading`, a `credited` answer carries `then`, the automatic transfer ([After a top-up](#after-a-top-up)) |
| `exchange_balances` | `exchange` | the detected `mode`, the `deposit` account (`account`, `availableUSDT`, `field`), the `trading` account (`account`, `transferableUSDT`, `field`), for KuCoin Classic the `spot` account (`account` `TRADE`, `label` `spot account`, `availableUSDT`, `field`), and `transferNeeded`; a figure that cannot be read is `null` with its `error` code and `message` on its account, and `unreadable` names it, while the mode, the accounts and every other figure are still shown; moves nothing |
| `exchange_transfer` | `exchange`, `direction` (`to_trading`/`to_deposit`), `amount` (exact decimal string or `"max"`), `from?` (only `"spot"`: KuCoin Classic, `to_trading`; see [KuCoin's spot account](#kucoins-spot-account)) | moves the funds at once, no card: `done`, `pending`, `refused` (`nothingMoved: true`) or `unknown`, with `transferId`, accounts, amount and the exchange's id or code; `notNeeded` in a mode with one account; or a hold (nothing moved) |
| `exchange_transfer_status` | `transferId` (`tr-…`) | the journaled transfer's state, read from the exchange; never sends |
| `withdraw_prepare` | `exchange`, `amount` (exact decimal string: what must arrive; no `"max"`), `network?` (`bsc`/`arbitrum`); no address input | a withdrawal plan (`withdrawalId` `wd-…`, hash, 15-minute expiry, exchange, mode, source account, network, token, hot-wallet address, amount, the exchange's fee and its fee mode, the debit, the available USDT, the minimum, the read times), or a hold; sends nothing ([Withdrawals to the hot wallet](#withdrawals-to-the-hot-wallet)) |
| `withdraw_confirm` | `withdrawalId` | opens the one confirmation card; only on approval: the checks, the journal write and one call to the exchange: `pending`, `refused` (nothing withdrawn), `held` (nothing withdrawn) or `unknown`; `declined`, `unanswered` and `expired` send nothing. A repeated call never sends again |
| `withdraw_status` | `withdrawalId` | `prepared`, `expired`, `declined`, `held`, `refused`, `pending`, `failed`, `arrived` (with `arrivedAmount` from the chain and `exchangeFee`) or `unknown`; never sends |
| `fundkit_credentials` | `provider` (`doppler`/`manual`), `exchanges`, `resume?` | the next private card to open |
| `fundkit_secret_submit` | `stepId`, `file` | the next card, or `ready` (with `resume`) |
| `fundkit_secret_cancel` | `stepId` | `cancelled`; a manual entry in progress keeps nothing |

When an exchange has no credentials, `topup_prepare`, `topup_confirm` and `topup_status` answer
`CREDENTIALS_NEEDED` with a `choiceStep` (Doppler Service Token first and default, manual entry second) and a
`resume` call. For a plan with a journaled transaction, `topup_status` first reads the chain: its
`CREDENTIALS_NEEDED` answer also carries the hash, the explorer link and what the chain shows (`onChain`), names
the exchange credit as the part awaiting verification (`awaiting`), and never says that nothing was sent; its
`resume` finishes the same plan's status once the credentials are connected.

## Network fee

The network fee is paid in the native coin from the hot wallet: BNB on BNB Smart Chain, ETH on Arbitrum One.
fundkit shows it in the plan and checks it twice; it never tops it up by itself, and its fee strategy is the
node's: gas limit = the node's transfer gas estimate × 1.2, fee per gas = the node's estimate (`maxFeePerGas`, or
`gasPrice` on a chain without a base fee).

- **In the plan.** `topup_prepare` estimates the transfer's gas and reads the hot wallet's native balance on the
  plan's network. The plan gets `hotWalletGas`: `symbol` (`BNB` or `ETH`), `balance` and `estimatedFee` (decimal
  strings in the native coin; `estimatedFee` = gas limit × `maxFeePerGas`, or × `gasPrice`, the most the fee can
  be) and `enough` (`true`). It is covered by the plan hash, like `hotWalletBalance`. The card shows
  `Hot-wallet BNB on BNB Smart Chain: <balance> BNB; network fee up to <estimatedFee> BNB` (ETH and Arbitrum One
  on Arbitrum).
- **Too little at prepare.** A balance below `estimatedFee` holds `INSUFFICIENT_GAS` naming the balance, the fee
  and the coin; no plan is made and nothing is sent. A failed estimate holds `GAS_ESTIMATE_FAILED`, also without
  a plan. See [Too little BNB or ETH for the network fee](troubleshooting.md#too-little-bnb-or-eth-for-the-network-fee).
- **Again at confirm.** After the approval, `topup_confirm` estimates the fee again, reserves the nonce, reads
  the plan's record again and checks the expiry; then it reads the native balance again and compares it with the
  fee of the transaction it is about to sign (the same gas limit and fee per gas), checks the expiry once more and
  calls the signer, with nothing awaited between that last check and the call. A shortfall holds
  `INSUFFICIENT_GAS` with `nothingSent: true`: nothing is signed, the nonce reservation is cleared, later plans are
  not blocked, and the plan stays confirmable until it expires. A failed estimate there is `GAS_ESTIMATE_FAILED`
  with `nothingSent: true`, in plain words.

A refusal at or after the broadcast attempt (for example, the node answers that the wallet has too little BNB/ETH,
when the balance dropped after the check) is reported as `status: "unknown"` with the transaction hash and the
node's own words ("the node answered: …"); the plan is never re-signed or re-sent. Until that transaction's nonce
is used on chain, later plans from the same wallet on that chain hold `EARLIER_TRANSFER_UNRESOLVED`; see
[Unblocking a held wallet](troubleshooting.md#unblocking-a-held-wallet).

## The confirmation card

The card's message starts with a short summary, then one empty line, a line `Details:` and every plan field
(the plan id and expiry, hot wallet, exchange, network and chain id, token contract, the full deposit address with
its source, read time and memo/tag, amount, balances, deposit minimum, plan hash). The summary has three lines:

```
Send 2 USDT to your Gate account
Network: BNB Smart Chain (BEP20) · deposit address 0xE9005D…24BB
Network fee up to 0.000002091 BNB (hot wallet has 0.001768593042635314 BNB)
```

The deposit address is shortened to its first 8 characters (with `0x`) and its last 4; a memo or tag, if any,
follows as ` · memo <memo>`. The fee line takes the plan's `hotWalletGas` values as they are (exact decimals, no
rounding); a plan journaled before `hotWalletGas` existed has no fee line, so its summary has two lines.

The card stays open until the plan expires (not the MCP SDK's 60-second default). A card that gets no
answer by then, or that the client fails to show, is `CARD_NO_ANSWER`: nothing sent, and the plan stays
confirmable until it expires. So is a card whose `topup_confirm` call the client cancels or times out before the
owner answers: an approval given after that signs nothing (the assistant would never see the result); call
`topup_confirm` again. Only an explicit decline or dismissal ends the plan.

The agent calls `topup_confirm` alone, never in the same batch as other tool calls, so that the client shows the
card. The `next` of `topup_prepare` and the `topup_confirm` description say so, and that the card stays open until
the plan's `expiresAt`.

fundkit logs the card on stderr, as lines `fundkit: …` (the plan id, the server time and the outcome only; never a
secret): `card for plan <planId> sent at <time>; it stays open until <expiresAt>` when it sends the card request,
and `card for plan <planId>: wait ended at <time>: <outcome>` when the wait ends, where the outcome is `approved`,
`declined`, `dismissed`, `no answer (timed out)`, `no answer (request failed)` or `cancelled (the client cancelled
the topup_confirm call)`.

## Exactly once

The signed transaction and its hash are written to the journal before the broadcast: the
whole record is written (a short write is continued; a write that makes no progress, or fails, fails the save),
fsynced, renamed into place, read back byte for byte and inspected again; only a record that reads back as this
exact intact signed record is broadcast, and a failed save or check means no broadcast at all (with
`broadcastAttempted: false`; "nothing sent" only while the plan's record is still its intact `prepared` one).
Before signing, the nonce chosen for the plan is journaled as a field of its own (`nonceReservation`: plan id,
plan hash, chain id, nonce); the signed transaction must carry exactly that nonce, before the broadcast and on
every later inspection of the record. Once that reservation is durable, and in this order immediately before the
signer is called, the plan's own record is read again (damaged now, the plan is possibly sent and is not signed,
`PLAN_CORRUPT`), the plan's expiry is checked (`PLAN_EXPIRED`), the native coin is read again against the fee
(`INSUFFICIENT_GAS`, see [Network fee](#network-fee)) and the expiry is checked once more. A confirm that ends without journaling a signed
transaction (the signer refused, for example `WALLET_ADDRESS_MISMATCH`, or a check held) clears its reservation
before it answers, and a refused plan keeps none; a reservation left by a confirm that stopped before signing is
cleared by the next confirm on that wallet and chain, under the wallet+chain lock, before its nonce is chosen
(`WALLET_BUSY` while a confirmation of that plan is running). No two intact records hold the same reservation. After the broadcast, its outcome is journaled only over the exact signed
record this confirm wrote: a record that changed or was damaged meanwhile is left as it is (so that plan is
possibly sent, see [Damaged journal records](#damaged-journal-records)) and the answer still carries the outcome and the hash, with
`journalDamaged: true`; any later confirm of that plan returns the journaled hash without signing again, across
repeated confirms, restarts and timeouts. Only a broadcast the node accepted is `status: "sent"`. Any other
outcome once the transaction is journaled (an error answer from the node, including "insufficient funds" for
the fee, a timeout, a dropped connection, or a failure to journal the outcome) is `status: "unknown"` with the
hash, the explorer link and the node's own words, never "nothing sent", and is never retried or re-signed. The
node has accepted the broadcast only when its answer is this transaction's own hash, computed by fundkit from the
signed bytes (any letter case); an answer of `null`, no result, another hash or anything that is not a string is
`unknown` (`BROADCAST_UNACKNOWLEDGED`, with the node's answer). `nothingSent: true` is
said only when the broadcast was never attempted. `topup_status` then reads the chain by hash and the
exchange's deposit record, always both. A receipt is used only when its `transactionHash` is a well-formed hash
equal to the journaled one; any other receipt (or transaction) the node answers with is not this transaction's,
so the RPC evidence is unavailable (`unavailable`: `RPC_RECEIPT_MISMATCH` or `RPC_TRANSACTION_MISMATCH`) and the
exchange's is still reported. A receipt for this hash whose status is explicitly reverted (`0x0`) is `failed`
only when the exchange's deposit-history search completed and lists no deposit with the hash; the reason then
says exactly "the receipt for this hash reports the transaction reverted; verify on the explorer link" (fundkit
does not infer from one receipt what the transfer did). If the exchange lists one (credited or not), the two contradict each
other and the answer is `unknown` with both (`onChain.reverted`, `exchangeRecord`); if the exchange could not be
read, or its search did not complete (`HISTORY_INCOMPLETE`, see [Deposit lookup](#deposit-lookup)), it is `unknown` too.
While the exchange's search window holds deposit records without a transaction hash (an empty or blank hash),
one of them may be this transfer, so the answer is `unknown`, never `failed`.
Nothing else is ever `failed`; a receipt whose status is missing or not recognised proves nothing. Otherwise, if the exchange lists the
hash, its record decides (`pending`/`credited`/`held`), whether or not the RPC node shows a receipt
(some load-balanced or pruned nodes lack receipts of mined transactions). `credited` is reported only on the
exchange's final success status: a provisional credit (MEXC `9` PRE_SUCCESS, KuCoin `PRE_SUCCESS`, WhiteBIT
`29`) is `pending` with the raw status and the note (`exchangeNote`) "credited provisionally by <Exchange>;
waiting for its final confirmation". A `held` record carries the note "held by <Exchange> (<status text>); this
usually clears by itself; do not send again". A record whose hash is empty or blank is skipped; when no record
matches, the answer notes "<Exchange> listed N deposit record(s) without a transaction hash; check them in its
history". An exchange that rejected or rolled
back the deposit (Binance `2`, Bybit `4` and `70011`) is `held` with its own text, `exchangeRejected: true`
and a plain note (`exchangeNote`): with a successful receipt, the USDT left the hot wallet on-chain and the
exchange rejected or rolled back the credit, so the owner contacts the exchange with the hash. With a successful receipt and no
record yet: `pending`; with a receipt without a recognisable status and no record: `unknown`, pointing to the
explorer link. With no receipt but the transaction in a block on this node (a node that withholds the
receipt), and no record: `unknown`, keeping the block number: "mined in block N, receipt not available from this
node, execution outcome unknown", never "not mined". With no receipt and no record: `pending` while the node
still has the transaction in its pool, otherwise `unknown`, saying that this RPC node shows no receipt and whether the hot wallet's nonce has moved on,
so the owner checks the explorer link. fundkit never infers `failed` from the nonce. The RPC
node and the exchange are read independently: when one of them cannot be read, the answer still carries the
hash, the explorer link and what the other gave, and `unavailable` names the part that failed (`rpc` or
`exchange`) with its error code and message. Its status is the most specific one what was read supports: the
exchange's record if it lists the hash; `unknown` (with `onChain.success: true` when the receipt was read) when
the exchange could not be read; `unknown` when the RPC node could not be read and the exchange lists nothing
yet. It is never `failed` without a reverted receipt for this hash and a completed exchange search that lists
no deposit with the hash.

## One confirm at a time

A confirm holds the plan's lock file, exclusive between processes on the host: it
appears atomically with its owner (pid, a random nonce and, on Linux, the process start time, written to a
temporary file and hard-linked into place), and a lock left by a dead process (or by a process whose pid was
since reused: another start time) is reclaimed only by the one process that creates the reclaim marker for that
owner, while the lock still names that owner (see
[A wallet lock that will not clear](troubleshooting.md#a-wallet-lock-that-will-not-clear)). After the card is approved, the confirm reads the
plan's journal record again and signs only if it is still `prepared`; a record that is already signed, sent,
unknown or refused is answered as it stands. A repeat confirm of a plan whose intact record already holds a
journaled transaction answers that transaction (its hash, `already: true`) without taking the plan lock, so it is
never `CONFIRM_IN_PROGRESS`. A repeat confirm that arrives while the first confirm still runs and before its
transaction is journaled may answer `CONFIRM_IN_PROGRESS` without a hash; it never sends a second transaction.
Once the transaction is journaled, every repeat returns the original hash.

## One transaction per nonce

The hot wallet's nonces on each chain belong to one confirm at a time, in every
process: a confirm holds the wallet+chain lock (same mechanism as the plan lock) from choosing the nonce through
journaling the signed transaction and the broadcast attempt; a confirm that cannot get it within 30 s holds
`WALLET_BUSY` (nothing signed; call `topup_confirm` again). While another plan on the same wallet and chain has
a journaled transaction whose nonce the chain has not used yet (any state: signed, sent, unknown), a confirm
holds `EARLIER_TRANSFER_UNRESOLVED` before the card and again under the lock, naming that plan, its hash, nonce
and explorer link; nothing is signed and the plan stays confirmable until it expires. The hold ends when that
nonce is used on chain: the earlier transaction is mined, or any other transaction from the wallet uses that
nonce (fundkit never re-sends the earlier one). So two approved plans never sign the same transaction, and each
reported credit is a transfer of its own: if two journal records hold the same transaction (as fundkit 0.3.0 up
to commit `7fdef90` could write), `topup_status` reports its status for the plan that signed it first and
`unknown` (`sharedWith`) for the other.

## Damaged journal records

**A damaged journal record** is `PLAN_CORRUPT` with `status: "unknown"` and `possiblySent: true`. The state
directory is trusted local storage, and fundkit trusts a journal record only when it is intact: the file is
readable JSON of version 1, its plan passes its hash check and names its own plan id, a known network, a hot
wallet, a deposit address, an amount and an expiry, and its state is known; for `prepared` and `refused` it
holds no transaction (and `refused` its refusal); for a state at or after signing (`signed`, `broadcast`,
`unknown`, `rejected`) it holds a signed transaction that decodes, whose hash is the journaled `tx.hash`, signed
by the plan's hot wallet on the plan's chain, and that is exactly the plan's transfer (token, recipient,
amount), with a `nonceReservation` bound to the record's own plan id, plan hash and chain whose nonce is the
signed transaction's (a record that holds another plan's transfer, or no reservation, fails). Only an intact
`prepared` or `refused` record is ever answered "nothing sent". Any other record (an
empty, truncated or unreadable file, missing fields, an unknown state, any failed check, a record that changed
while the card was open, any other `.json` file in `plans/`) is never signed or sent again, and
`topup_confirm` and `topup_status` answer it as possibly sent: the transaction hash as journaled (`txHash`;
`txHashSource` says it is not verified), the fields that passed their checks (`verified`, only when the plan
passes its hash check), every damaged field (`damagedFields`), the explorer link on the plan's network (or on
every network, `explorers`, when the network is not verified) and the file's path. fundkit never takes a wallet,
chain or nonce from data that failed a check: what damaged signed bytes decode to is shown only under
`unverified`. A damaged record blocks only its own plan: it contributes nothing to another plan's nonce (the next
nonce is the node's pending nonce, above the nonces of intact records), and other plans on any wallet and chain go
on. Only the transaction hash a damaged record names (as journaled, or of its signed bytes) is used, to refuse a
transaction identical to it for another plan (`DUPLICATE_TRANSACTION`). While any damaged record is in `plans/`,
every `topup_prepare`, `topup_confirm` and `topup_status` result carries `journalWarning`: each damaged record
(`damagedRecords`: plan id, file, damage, damaged fields, the fields that passed, the hash as journaled), until
the owner resolves it as described in
[A damaged journal record](troubleshooting.md#a-damaged-journal-record). fundkit assumes no other process modifies the
state directory while it runs; protection against deliberate tampering is out of scope. If a damaged record's
transaction was not mined, a later plan's transaction from the same wallet and chain may take its nonce; then only
one of the two mines, and each plan's status says what the chain and the exchange show for its own hash (never
`credited` without the exchange's credit, never "nothing sent" for a journaled transaction).

## Exchange deposit status mapping

Binance (`sapi/v1/capital/deposit/hisrec`, [docs](https://developers.binance.com/docs/wallet/capital/deposite-history)):
`0` pending, `1` and `6` credited (`6`, "credited but cannot withdraw": the money is on the exchange, but Binance has
not unlocked it yet; the answer says so, with `depositLocked: true`, and the automatic transfer waits for `1`), `2`
(rejected) held as rejected by the exchange, `7` (Wrong Deposit) and `8` (Waiting User confirm) held; any
row with `travelRuleStatus` 1 (travel rule information required) is held whatever its status. Bybit
(`/v5/asset/deposit/query-record`, [status docs](https://bybit-exchange.github.io/docs/v5/enum#depositstatus),
[record docs](https://bybit-exchange.github.io/docs/v5/asset/deposit/deposit-record)): `3`, `10012`, `70012`
credited; `4` (deposit failed), `70011` (deposit rolled back) held as rejected by the exchange; `0`, `1`, `2`,
`7`, `10011`, `70013` pending; whatever the status, `depositType`
10 (daily deposit limit reached), 20 (AML check, materials required) or 50 (blocked deposit) and
`travelRuleStatus` 1 (counterparty information required), 2 (travel-rule review pending) or 3 (travel-rule
review rejected) are held, with Bybit's own text in `exchangeStatus.text`. Any undocumented value is reported as
`pending` with the raw value. The credited amount is taken only from a decimal string sent as a JSON string;
otherwise the answer has `amount: null` and `amountUnavailable` with the reason.

## Slice 2 exchanges

Status fields (sources quoted in `src/venues/<exchange>.mjs`). OKX (`state`,
[docs](https://www.okx.com/docs-v5/en/)): `1`, `2` credited; `0` pending; `8`, `11`, `12`, `13`, `14`, `17` held.
Gate (`status`, [docs](https://www.gate.com/docs/developers/apiv4/en/)): `DONE`, `DEP_CREDITED` credited; `PEND`,
`TRACK` pending; `REVIEW`, `BLOCKED`, `MANUAL` and any record with `refund_status` held; `INVALID` rejected. Bitget
Classic (`status`): `success` credited, `pending` pending, `fail` rejected. KuCoin Classic (`status`, including the
statuses of KuCoin's 2026-06-03 API upgrade): `SUCCESS` credited; `PRE_SUCCESS` (provisional), `PROCESSING`, `WALLET_PROCESSING`
pending; `WAIT_TRM_MGT`, `TRM_MGT_REJECTED`, `WAIT_RISK_MGT`, `RISK_MGT_REJECTED`, `ROLLBACKING` held; `FAILURE`,
`ROLLBACK` rejected. MEXC (`status`, [docs](https://mexcdevelop.github.io/apidocs/spot_v3_en/)): `5`, `12`
credited; `9` (PRE_SUCCESS, provisional), `2`, `3`, `4` pending; `1`, `6`, `8`, `11` held; `7`, `10` rejected. WhiteBIT (`status`,
[docs](https://docs.whitebit.com/api-reference/account-wallet/get-deposit-withdraw-history.md)): `3`, `7`
credited; `29` (credited, on hold until the network fully confirms; provisional), `15`, `23` pending; `5` (unconfirmed by user), `21`,
`22`, `26`, `27`, `28` held; `4`, `9` rejected. "Rejected" is `held` with `exchangeRejected: true`, as above. For
these exchanges an undocumented status is `unknown` with the raw value. Deposit minimum: OKX `minDep`, Bitget
`minDepositAmount`, KuCoin `depositMinSize`; WhiteBIT `limits.deposit[network].min` and the address answer's
`required.minAmount`, the higher of the two when both are published; Gate the address answer's
`min_deposit_amount`, only when that answer is unambiguous for the chain (exactly one `multichain_addresses` row,
for the chosen chain, whose address is the top-level `address`, compared as a checked EVM address, so lowercase and
EIP-55 spellings match). `topup_prepare` applies a minimum from the
address read too, and `topup_confirm` applies it again after the card (a raised minimum holds
`BELOW_DEPOSIT_MINIMUM`; nothing is signed). Otherwise, and on MEXC, `Destination deposit minimum unknown.` Token contract: checked against OKX `ctAddr`, Gate `contract_address`,
Bitget and KuCoin `contractAddress`, MEXC `contract`, as the full address (any letter case) on every exchange;
only OKX `ctAddr` (and Bybit's deposit-address row, which documents the last 6 characters only) may be a suffix of
at least 6 characters; WhiteBIT publishes none, and an empty contract confirms
nothing: the plan and card then say `Token contract not confirmed by <Exchange>.` Deposit address: Gate's and
WhiteBIT's reads create the owner's address on first use; on the others, an account without one holds
`DEPOSIT_ADDRESS_MISSING` (open the exchange's deposit page for USDT on that network once). fundkit never calls an
address-create endpoint. OKX uses the row marked `selected`; KuCoin the v3 endpoint; Bitget its own chain id
`BEP20`; MEXC the row whose `network` is the currency-config row's. A MEXC deposit record's `coin` is `USDT`, or
`USDT-<network>` with the plan's `netWork` id or config-row network name, in any ASCII letter case (ticker
included; only `a`-`z` and `A`-`Z` fold, so `ſ`, `ı` or `ﬀ` never match); anything else is `BAD_RESPONSE`.

## Exchange field types

Every exchange field fundkit decides on must have its documented JSON type on the
wire, as recorded from the raw response (`src/venues/wire.mjs`), not as ccxt hands it over: ccxt re-quotes every
number of a response that holds an integer above 2^53, so the JSON number `1` would otherwise pass as the string
`"1"`. Strings: Bybit `chainDeposit`, `depositMin`, `contractAddress`, `depositType`; Binance `depositMin`,
`depositDust`, `contractAddress`; credited amounts. Integers: Bybit `retCode`, `status`, `travelRuleStatus`;
Binance `status`, `travelRuleStatus`, `isDefault` (only `1` or `"1"` marks the default address, not `"01"`;
Bybit `retCode` is success only for `0` or `"0"`, not `"00"`); an integer is read as a JSON number written on the wire
without a fraction or an exponent (`1`, not `1.0` or `1.00000000000000001`, which parse to the same number), or
as a JSON string of decimal digits only (`"0"`, `"03"`; not `"-1"`, `"1.0"`, `" 1"` or `"abc"`), which Bybit V5
sends for documented integers such as `travelRuleStatus`. Slice 2: integers Gate `is_disabled`,
`is_deposit_disabled`, `is_tag`, `obtain_failed`; MEXC and WhiteBIT `status`; OKX `state` (documented as a string of
digits); strings Gate, Bitget and KuCoin `status`, contracts and minimums, every amount and hash; booleans OKX
`canDep`, `selected`, KuCoin `isDepositEnabled`, `needTag`, MEXC `depositEnable`, WhiteBIT `can_deposit`; Bitget
`rechargeable`/`needTag` as the JSON boolean or the string `"true"`/`"false"` it sends. Booleans: Binance `depositEnable`, `busy`, `withdrawTag`. A
mismatch holds: `DEPOSIT_FLAG_UNREADABLE`, `MEMO_FLAG_UNREADABLE`, `CONTRACT_MISMATCH`,
`DEPOSIT_MINIMUM_UNREADABLE`/`DEPOSIT_DUST_UNREADABLE`, or `BAD_RESPONSE` for a deposit record (then
`topup_status` treats the exchange as unreadable). Every list read (coin info rows and chains, Binance
`networkList` and address list, each deposit-history page: Bybit `result.rows`, Binance the top-level list) must
be a list of records; a missing or malformed one is `BAD_RESPONSE`, never an empty history, so it can never
make a reverted receipt `failed`.

## Deposit lookup

`topup_status` searches the exchange's deposit history from 10 minutes before the plan was
created through the time of the lookup, in successive windows of just under each API's maximum (Binance 90 days,
Bybit 30 days), so a credit listed weeks or months later is still found. It first queries every window filtered by
the transaction hash (Binance `txId`, Bybit `txID`); when that finds nothing, it pages through each window and
matches the hash itself (case-insensitive, with or without `0x`), at most 20 pages of 1000 (Binance) or 40 pages of
50 (Bybit) per window. One search makes at most 60 requests (Binance) or 120 (Bybit) in all: a hash query and a
page in each window of over seven (Binance) or almost five (Bybit) years of sparse history. The search has three
outcomes: the matching record; a completed search without it ("no deposit"); or an incomplete search
(`HISTORY_INCOMPLETE`): a row whose hash field (`txId`, `txID`) is not a JSON string, a Bybit `nextPageCursor` that
is not a string, a full Bybit page (50 records) without the match whose `nextPageCursor` is missing or `null`
(neither a cursor to the next page nor Bybit's end of history, an empty string), a window's page cap reached while
more pages remain (a cursor left, a full last Binance page), or
the request budget used up before every window was searched. Only a completed search is a valid negative; an
incomplete one is reported under `unavailable` like an unreadable exchange.

## Deposit lookup (slice 2)

The same three outcomes, with each exchange's limits: OKX the `txId` query, then
pages of 100 back from the lookup time with `after` to the plan (20 pages at most); Gate windows of under 30 days,
pages of 500 by `offset` (20 per window); Bitget windows of under 90 days, pages of 100 by `idLessThan`; KuCoin
windows of under one day (KuCoin documents no limit), pages of 500 by `currentPage`; MEXC windows of under 7 days,
only within the last 90 days (a plan older than that is `HISTORY_INCOMPLETE` unless found), one page of 1000 per
window (a full page without the match is incomplete); WhiteBIT pages of 100, newest first, until a page ends the
history or reaches records older than the plan (offset cap 10000). Hashes match case-insensitively, without the
MEXC `:<digits>` and KuCoin `@…` suffixes. WhiteBIT documents the record's `network` as "string, nullable": when it
is present and not null it must be the plan's network id (`BEP20`, `ARBITRUM`), anything else is `BAD_RESPONSE`;
when it is omitted or `null`, the record is accepted on the hash, the ticker `USDT` and the amount, and its status
maps as usual.

## Transfers between accounts

Phase B moves USDT between each exchange's deposit account and its trading account, in both directions, with
no confirmation card: on request (`exchange_transfer`) and once after a credited top-up whose plan asked for it
(`thenToTrading`). Only USDT, only these account pairs, no sub-accounts, no borrowing, no automatic retries.
Every call goes to the exchange's own endpoint (ccxt `transfer()` is never used); the sources are quoted in
`src/transfers/<exchange>.mjs`.

| Exchange | Mode (how it is read) | Deposit account | Trading account | Transfer | Transferable out of trading | Live-verified |
| --- | --- | --- | --- | --- | --- | --- |
| Binance | classic (`GET /sapi/v1/portfolio/account` answers -21001) | `MAIN` (Spot); `FUNDING` when the deposit record's `walletType` is 1 | `UMFUTURE` | `POST /sapi/v1/asset/transfer` | `/fapi/v3/balance` `maxWithdrawAmount` | live-verified 2026-12-11 |
| Binance | PM (`accountType` `PM_2`), PM Pro (`PM_1`, `PM_3`) | `MAIN` / `FUNDING` | cross margin (`MAIN_MARGIN`, `MARGIN_MAIN`, `FUNDING_MARGIN`, `MARGIN_FUNDING`) | `POST /sapi/v1/asset/transfer` | PM `/papi/v1/margin/maxWithdraw` `amount`; PM Pro `/fapi/v1/pmAccountInfo` `maxWithdrawAmount`; `to_deposit` refused while USDT is borrowed (`crossMarginBorrowed`) | not live-verified |
| Bybit | UTA 1.0/2.0 (`/v5/account/info` `unifiedMarginStatus` 3–6; 1, classic, is `ACCOUNT_MODE_UNKNOWN`) | `FUND` | `UNIFIED` | `/v5/asset/transfer/inter-transfer` with `transferId` | `/v5/account/withdrawal` `availableWithdrawal` | `unifiedMarginStatus` 5 (UTA 2.0): live-verified 2026-12-11; 3, 4, 6: not live-verified |
| OKX | any `acctLv` 1–4 (`/api/v5/account/config`) | `6` | `18` | `/api/v5/asset/transfer` with `clientId`, then `transfer-state` | `/api/v5/account/max-withdrawal` `maxWd` | `acctLv` 2: live-verified 2026-12-11; 1, 3, 4: not live-verified |
| Gate | classic (`/unified/unified_mode` `classic`) | `spot` | `futures`, settle `usdt` | `POST /wallet/transfers`, then `GET /wallet/transfers?tx_id=`, else the futures account book `dnw` | `/futures/usdt/accounts` `available` | live-verified 2026-12-11 |
| Gate | `single_currency`, `multi_currency`, `portfolio` | spot = unified | (same account) | none: `notNeeded` | — | not live-verified |
| Bitget | Classic (`/api/v3/account/settings` answers 25245, or a non-success code with exactly the msg `You are in Classic Account mode, and the Unified Account API is not supported at this time`, which a real Classic account sends and Bitget's error-code pages do not list) | `spot` | `usdt_futures` | `/api/v2/spot/wallet/transfer` with `clientOid`; `transferRecords` | `/api/v2/mix/account/account` `maxTransferOut` | live-verified 2026-12-11 |
| Bitget | UTA (`accountMode` `unified`; anything else is `ACCOUNT_MODE_UNKNOWN`) | `spot` (funding) | `uta` | `/api/v3/account/transfer`, `allowBorrow=no`, `clientOid`; `sub-transfer-record` | `/api/v3/account/max-transferable` `maxTransfer` | not live-verified |
| KuCoin | Classic (`/api/ua/v2/account/mode` `selfAccountMode` `CLASSIC`) | `MAIN`; `TRADE` (spot) after a top-up whose address credits it, or with `from: "spot"` | `CONTRACT` | `/api/v3/accounts/universal-transfer` with `clientOid`; the ledger of the source account | futures `account-overview` `maxWithdrawAmount` (a JSON number, read from its wire text) | live-verified 2026-12-11 |
| KuCoin | UTA (`UNIFIED`) | `FUNDING` | `UNIFIED` | `/api/ua/v2/account/transfer` with `clientOid`, signed by fundkit; the UA ledger | `/api/ua/v2/account/transfer-quota` `transferable` | not live-verified |
| MEXC | — | `SPOT` | `FUTURES` | `POST /api/v3/capital/transfer` (no client id) | the smaller of `availableBalance` and `cashBalance` from `/api/v1/private/account/asset/USDT` (JSON numbers, read from their wire text) | live-verified 2026-12-11 |
| WhiteBIT | — | `main` | `collateral` | `/api/v4/main-account/transfer` (no client id) | the smaller of `availableWithoutBorrow` and `freeMargin` | live-verified 2026-12-11 |

A mode that cannot be read, or is not in this table, is `ACCOUNT_MODE_UNKNOWN` and nothing is moved; when the read
failed, the message gives the exchange's own error code next to its text (for example `code 40014: Incorrect
permissions`). The permission each mode read needs is in [Secrets](secrets.md#mode-read-permissions). Bitget and
KuCoin top-ups use the same mode read: in a UTA they read the deposit address and history of the unified account
(Bitget v3 `deposit-address` and `deposit-records`, matched by `recordId`; KuCoin `/api/ua/v2/asset/deposit/address`
and `/history`). Top-ups in these UTA modes are not live-verified either.

**Amounts.** `to_trading` never asks for more than the deposit account's available USDT (WhiteBIT: `main_balance`
less `pending_deposit_amount`, which cannot move to collateral), `to_deposit` never for more than the transferable
figure read just before the call; `"max"` is that figure cut to the exchange's precision (8 decimals: none of the
eight documents another, WhiteBIT documents 8). A larger amount is `TRANSFER_EXCEEDS_AVAILABLE`, an amount with
more decimals `AMOUNT_TOO_PRECISE`; nothing is moved. Amounts come only from decimal JSON strings, with these
exceptions: KuCoin's futures `maxWithdrawAmount`, and MEXC's futures `availableBalance` and `cashBalance`, are JSON
numbers on the wire. Each is read exactly from its text on the wire, in plain decimal or exponent syntax (`4.6E-9`
is `0.0000000046`, `1e2` is `100`), converted by exact decimal string arithmetic and never through a JS number; a
negative value, a missing value or any other syntax (another type; for MEXC also a JSON string, and for both a JSON
string in exponent syntax such as `"4.6E-9"`) is a hold (`TRANSFER_AVAILABLE_UNREADABLE`) and nothing is moved.
MEXC's transferable figure is the smaller of `availableBalance` and `cashBalance`. A figure below the precision is
cut to zero: `"max"` toward the deposit account with `0.0000000046` transferable is `TRANSFER_NOTHING_AVAILABLE`,
never a transfer of 0.

**One figure per direction.** `to_trading` reads only the deposit-side figure, and `to_deposit` (also `"max"`)
only the trading-side figure, so an unreadable figure on the other side never blocks a transfer. `exchange_balances`
reads both: when one cannot be read, it still returns the mode, the accounts and every figure it could read, and
gives the unreadable one as `null` with its code (`error`, `message`).

**Journal, no resend.** Before the call every transfer is journaled in `$FUNDKIT_STATE_DIR/transfers/` (one file
`tr-<32 hex>.json`, the same atomic, fsynced write as plans): id, exchange, mode, accounts, amount, client id and
time. One transfer at a time per exchange (`TRANSFER_BUSY`). A journaled transfer is sent at most once, across
calls and MCP restarts: `exchange_transfer_status` only reads. `node bin/fundkit.mjs inspect <transferId>` prints a
record. Transfer records and top-up records never appear in each other's `journalWarning`.

**Outcomes.** `done` only on documented evidence: a success status, or a matching history or state record.
`pending` on a documented pending status (WhiteBIT: its 201 "accepted, the funds move after the response" until
the history lists it). `refused` only on a documented refusal code (insufficient balance, a missing permission:
`TRANSFER_PERMISSION_MISSING` naming the permission, see [Secrets](secrets.md#transfer-permissions)); a refused
answer says nothing was moved. The code is read from the exchange's own error body, also where ccxt drops it from
its error (Binance `-1002` "You are not authorized to execute this request.", a key without Permits Universal
Transfer, which ccxt raises as `PermissionDenied`); the answer gives the code and its text. A Binance code that
fundkit does not list stays `unknown`, and its `exchangeText` also quotes Binance's `msg` when it is a JSON string,
redacted like every exchange text (`Binance answered the undocumented code 331020: "<msg>"`). Anything else is `unknown`: a lost answer, an undocumented error, a history search
with no candidate or with more than one; an `unknown` answer says where to check and never says nothing moved.
`exchange_transfer_status` resolves by client id where the exchange has one and a lookup for it (Bybit `transferId`,
OKX `clientId`, Bitget `clientOid`), or by the exchange's own id from the transfer answer: Binance `tranId` in its
transfer history, compared exactly as sent; Gate `tx_id` with `GET /wallet/transfers?tx_id=` (`success`, `pending`,
`fail`), and when that gives no documented answer (an error such as `ORDER_NOT_EXISTS`, another status or
`tx_id`), Gate's futures account book as below, never `refused`. fundkit does not use Gate's
`/wallet/order_status`: it is the status of transfers between a main account and its sub-accounts, and it answers
`ORDER_NOT_EXISTS` for these transfers. Binance lists a transfer's time in whole seconds, so its history is read
from 60 s before the journaled time. Otherwise a transfer resolves by direction, amount and time after the
journaled time (for Binance: from the journaled time's whole second on) in the exchange's history (Binance transfer
history, Gate futures account book `dnw`, KuCoin ledger, MEXC transfer history, WhiteBIT transfer history), where a
record another journaled transfer holds is no candidate: its
exchange id or the record its `done` rests on, and for a Gate transfer done by its `tx_id` the one matching record
between its journaled time and its done check (± 60 s; with none or several there, every matching record from that
window's start on). A record that does not carry the transfer's own id is evidence only when it cannot be another
transfer's: every other journaled transfer of the same accounts and amount that is not resolved yet (journaled,
`unknown` or `pending`) and has no id of its own in the record (Binance and MEXC: no `tranId`) may own a matching
record from 60 s before its journaled time on. With fewer matching records than transfers that may own them, each
stays `unknown` and the answer names the others; with as many, they pair up in journaled order and each is `done`
on its own record, never two on one. So after a lost answer, a later identical transfer on KuCoin or WhiteBIT (and
one without a `tranId` on Binance or MEXC) may stay `unknown` until the history settles which transfer moved.

### After a top-up

`topup_prepare` plans the automatic transfer unless the caller passes `thenToTrading: false` (default `true`;
earlier builds defaulted to `false`, and a plan journaled by one keeps and uses its own recorded value: one without
`thenToTrading` is confirmed and resolved without a transfer). With it, `topup_prepare` reads the
account mode (no plan when it is unknown), records `thenToTrading` `{account, mode, depositAccount,
depositCreditsTrading}` in the plan (part of its hash) and the card shows `Then: move the credited USDT to the
<Exchange> trading account (<account>)`. When `topup_status` first sees the final `credited`, it creates the plan's
one transfer (`tr-` and the plan id's 32 hex digits) under the plan lock, for exactly the credited amount; later
calls report that transfer under `then`. `then.status` is `notNeeded` when the mode needs no transfer (Gate unified)
or the exchange says the deposit went to the trading account (OKX address `to` 18; KuCoin `to` / `toAccountType`
the trading account); `noAmount` (with a note) when the credit has no amount; `waitingUnlock` while Binance has not
unlocked the deposit (below). A provisional credit (MEXC 9, KuCoin `PRE_SUCCESS`, WhiteBIT 29) is `pending` and
starts nothing. A hold at that point (for example `TRANSFER_EXCEEDS_AVAILABLE`) is journaled as the transfer's
outcome and never attempted again: move the USDT with `exchange_transfer`.

The account the transfer moves from:

- **Binance:** the wallet the deposit record's `walletType` names (0 Spot `MAIN`, 1 `FUNDING`); anything else is
  `TRANSFER_SOURCE_UNKNOWN`, journaled, nothing moved.
- **KuCoin Classic:** the account the deposit address's `to` named at `topup_prepare` (`GET
  /api/v3/deposit-addresses`, a JSON string, recorded as `thenToTrading.depositAccount`), compared in any letter
  case: `MAIN` moves `MAIN` → `CONTRACT`, `TRADE` moves `TRADE` → `CONTRACT`, `CONTRACT` needs none (`notNeeded`);
  any other value, or none, is `TRANSFER_SOURCE_UNKNOWN`, journaled as the transfer's outcome, nothing sent. KuCoin
  documents `to` as `main` or `trade`; the owner's funding run of 2026-12-13 (a Classic account) observed it per
  chain: `CONTRACT` for Arbitrum One and `TRADE` for BSC, and a BSC deposit was credited into `TRADE`. Before this
  build a `TRADE` deposit made the automatic transfer send `MAIN` → `CONTRACT`. KuCoin unified accounts are
  unchanged (`FUNDING` → `UNIFIED`). fundkit never asks KuCoin (or any exchange) to create a deposit address.
- **The others:** their deposit account in the table above.

**Binance: wait for the unlock.** While Binance's deposit status is `6` ("credited but cannot withdraw"),
`topup_status` answers `credited` (the money is on the exchange) with `depositLocked: true` and the `message`
"Binance has credited the deposit, but Binance has not unlocked this deposit yet (credited but cannot withdraw):
the USDT is on the exchange and cannot be moved or withdrawn until it is unlocked. Call topup_status again later.";
`then` is `{status: "waitingUnlock", nothingMoved: true}` with the `message` "the automatic transfer to the Binance
trading account (<account>) waits until Binance unlocks the deposit; nothing is sent or journaled until then. Call
topup_status again later.". Nothing is sent and nothing is journaled for the transfer. The first `topup_status` that
sees status `1` sends it as above. In the owner's funding run of 2026-12-13 a deposit stayed at status 6 for about
30 to 40 minutes; a `MAIN_UMFUTURE` transfer sent then was answered with code `331020`, which Binance does not
document, moved nothing and left no history record, and the same transfer after status 1 was done at once
(observed once).

### KuCoin's spot account

In a KuCoin Classic account `exchange_transfer` with `from: "spot"` and `direction: "to_trading"` moves USDT
already in the Spot account (`TRADE`) to the Futures account (`CONTRACT`) through the same
`/api/v3/accounts/universal-transfer` call (`fromAccountType` `TRADE`), never for more than `TRADE`'s `available`
(`GET /api/v1/accounts` with `type: 'trade'`) read just before the call (`TRANSFER_EXCEEDS_AVAILABLE`, nothing sent).
`exchange_transfer_status` resolves it like a `MAIN` → `CONTRACT` transfer, on the `TRADE` rows of the KuCoin ledger:
`done` only on a matching row, otherwise `unknown`. `from` takes only `"spot"`; on another exchange, on a KuCoin
unified account, with `to_deposit` (or any other `from` value reaching fundkit) it is `TRANSFER_SOURCE_UNSUPPORTED`
and nothing is sent. `exchange_balances` for KuCoin Classic also reports the Spot account's available USDT under
`spot`, next to the deposit and trading accounts.

## Withdrawals to the hot wallet

Phase C withdraws USDT from an exchange's deposit account to the owner's own hot wallet, over BNB Smart Chain or
Arbitrum One, after the owner approves a confirmation card, and follows it until the USDT has arrived on chain. Only
USDT, only `bsc` and `arbitrum`, only the hot wallet, no `"max"`, no cancelling, no automatic retries. Every call goes
to the exchange's own endpoint (ccxt `withdraw()` is never used); the sources are quoted in
`src/withdrawals/<exchange>.mjs`, and the exchange permissions and address preparation are in [Withdrawal
permissions and the hot-wallet address](secrets.md#withdrawal-permissions-and-the-hot-wallet-address).

**Destination.** No tool has an address input. The address is the hot wallet's as the signer process reports it, in
the EIP-55 form; the plan records it, and `withdraw_confirm` compares it with the signer's current address just
before the send (`HOT_WALLET_CHANGED`: nothing is sent).

**Amount and fee.** `amount` is what must arrive on the hot wallet; the exchange's fee comes on top. The plan's
`feeMode` is one of three:

- `on_top`: the exchange documents or lets fundkit choose that the fee comes on top (Bybit `feeType=0`, OKX `amt`,
  KuCoin `feeDeductType=EXTERNAL`, WhiteBIT `/withdraw-pay`). fundkit sends `amount`; the exchange debits
  `amount + fee`.
- `deducted`: the exchange takes the fee from the amount sent, observed live on 2026-12-12 (Binance, MEXC, Bitget; see
  "Fee mode observed live" below). fundkit sends `amount + fee` with the plan's fee (the plan's `debit`), so the exchange
  debits `amount + fee` and `amount` arrives. The minimum (`WITHDRAW_BELOW_MINIMUM`) and the precision
  (`AMOUNT_TOO_PRECISE`) are decided on that figure, and the hold texts name both the amount and the figure sent.
  After the card, a fresh fee that differs from the plan's in either direction is `WITHDRAW_FEE_CHANGED` (nothing
  sent). A record journaled with `feeMode` `unverified` by an earlier build (Binance or MEXC by the build at commit
  `9c5b37f`, Bitget by the build at commit `283d137` or earlier) stays intact, keeps its own fee mode and, if still
  confirmed, sends its amount unchanged.
- `unverified`: the fee mode is neither documented nor observed (Gate). fundkit sends the amount unchanged, and the
  card says that `amount` or `amount − fee` arrives.

In every mode the available USDT must cover `amount + fee`. The fee must be one
fixed readable figure: the fixed fee, a decimal string, with every percentage or extra part absent, empty or zero
(Bybit `withdrawPercentageFee`, OKX `burningFeeRate`, Gate `withdraw_percent_on_chains`, Bitget `extraWithdrawFee`,
KuCoin `withdrawFeeRate`, WhiteBIT `flex`); anything else is `WITHDRAW_FEE_UNREADABLE`. The figure sent (the amount, or `amount + fee` in fee mode `deducted`)
keeps at most the exchange's documented withdrawal precision for the network (Binance `withdrawIntegerMultiple`, Bybit `minAccuracy`,
OKX `wdTickSz`, Gate `decimal`, Bitget `withdrawMinScale` and `withdrawStep`, KuCoin `precision`, WhiteBIT
`currency_precision`, MEXC `withdrawIntegerMultiple`) and at most the token's decimals, and so does the amount itself
(`AMOUNT_TOO_PRECISE`). On MEXC, `withdrawIntegerMultiple` is a count of decimal places, not a step (Binance's is a
step, and the figure sent must be a multiple of it): the figure sent keeps at most that many decimal places, and at most the token's decimals; when it is absent or null only the token's decimals apply, and
anything but a JSON string of decimal digits is `WITHDRAW_CONFIG_UNREADABLE`. The plan's `precision` is the number of
decimal places that applies. MEXC's documentation calls the field "Withdraw amount increment" and shows it as the
string `"18"` ([Query the currency
information](https://www.mexc.com/api-docs/spot-v3/wallet-endpoints/query-the-currency-information)); observed live
2026-12-12: 18 on BSC, 6 on Arbitrum One; with `withdrawIntegerMultiple` 18 on BNB Smart Chain, MEXC accepted the
amount 1.

**Network.** A named network is used or refused (`NETWORK_NOT_LISTED`, `WITHDRAW_DISABLED`). Without one, fundkit
takes the first of `bsc`, `arbitrum` whose USDT withdrawal the exchange reports as enabled (a live read); a network
the exchange does not list is skipped, and none gives `NO_NETWORK_ENABLED`. The exchange's chain name is the one of
[Networks](#networks), checked against the exchange's coin configuration (the USDT contract too, where it publishes
one).

| Exchange | Mode | Source account | Withdraw call | On chain | Fee mode | fundkit's id | Found again by | Configuration read | Live-verified |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Binance | every mode | `MAIN` (Spot, `walletType=0`) | `POST /sapi/v1/capital/withdraw/apply` | — | deducted (sends `amount + fee`) | `withdrawOrderId` | `withdrawOrderId` in `GET /sapi/v1/capital/withdraw/history` | `GET /sapi/v1/capital/config/getall` | verified live 2026-12-12 at `283d137` to `arrived` with `deducted` (5 requested, 5.01 debited, 5 arrived); earlier (classic, BSC, at `aaf68cc`) the amount sent unchanged arrived less the fee (observed) |
| Bybit | UTA 1.0/2.0 (classic: `ACCOUNT_MODE_UNKNOWN`) | `FUND` (`accountType=FUND`) | `POST /v5/asset/withdraw/create` | `forceChain=1` | on top (`feeType=0`) | `requestId` (not searchable) | the answer's `withdrawID`; after a lost answer, address, chain, amount and time in `GET /v5/asset/withdraw/query-record` | `GET /v5/asset/coin/query-info` | unified account, `FUND`, BSC, 2026-12-12 at `283d137`: accepted, fee on top (10 requested, 10.15 debited); reading its status to `arrived`: fixed after that check ("Bybit's withdrawal records" below), not verified live |
| OKX | any `acctLv` | funding (`6`) | `POST /api/v5/asset/withdrawal` | `dest=4` | on top (`amt`) | `clientId` | `clientId` in `GET /api/v5/asset/withdrawal-history` | `GET /api/v5/asset/currencies` | `acctLv` 2, Arbitrum One: verified live 2026-12-12 to `arrived` (an earlier build of Phase C); 1, 3, 4: not verified live |
| Gate | classic | `spot` | `POST /withdrawals` | — | unverified | `withdraw_order_id` | the answer's `id`, else `withdraw_order_id`, in `GET /wallet/withdrawals` | `GET /wallet/currency_chains`, `GET /wallet/withdraw_status` | not verified live: spot, BSC, 2026-12-12, refused with `ADDRESS_NOT_USED`, then `INVALID_PARAM_VALUE`; nothing debited |
| Gate | `single_currency`, `multi_currency`, `portfolio` | unified account | `POST /withdrawals` | — | unverified | `withdraw_order_id` | as classic | as classic | not verified live |
| Bitget | Classic | spot | `POST /api/v2/spot/wallet/withdrawal` | `transferType=on_chain` | deducted (sends `amount + fee` as `size`) | `clientOid` | `clientOid` in `GET /api/v2/spot/wallet/withdrawal-records` | `GET /api/v2/spot/public/coins` | spot, BEP20: verified live 2026-12-12 at `283d137` to `arrived` with the amount sent unchanged (5 debited, 4.99 arrived); `deducted`: not verified live |
| Bitget | UTA | funding (`accountType=funding`) | `POST /api/v3/account/withdrawal` | `transferType=on_chain` | deducted (sends `amount + fee` as `size`) | `clientOid` | `clientOid` in `GET /api/v3/account/withdrawal-records` | `GET /api/v2/spot/public/coins` | not verified live (a UTA account was not tested) |
| KuCoin | Classic | `MAIN` (Funding) | `POST /api/v3/withdrawals` | `withdrawType=ADDRESS`, `isInner=false` | on top (`feeDeductType=EXTERNAL`) | `remark` = the withdrawal id | the answer's `withdrawalId`; else `remark`; else address, chain, amount and time, in `GET /api/v1/withdrawals` | `GET /api/v1/withdrawals/quotas`, `GET /api/v3/currencies/USDT` | BSC: verified live 2026-12-12 to `arrived` (an earlier build of Phase C); Arbitrum One: not verified live |
| KuCoin | UTA | `FUNDING` | `POST /api/ua/v2/asset/withdrawal` | `withdrawType=ADDRESS`, `isInner=false` | on top (`feeDeductType=EXTERNAL`) | `remark` | as Classic, in `GET /api/ua/v2/asset/withdrawal/history` | `GET /api/ua/v2/withdrawals/quotas`, `GET /api/v3/currencies/USDT` | not verified live |
| MEXC | — | `SPOT` | `POST /api/v3/capital/withdraw` (query string) | — | deducted (sends `amount + fee`) | `withdrawOrderId` | `withdrawOrderId` in the rows of `GET /api/v3/capital/withdraw/history` | `GET /api/v3/capital/config/getall` | verified live 2026-12-12 at `283d137` to `arrived` with `deducted` (0.5 requested, 0.51 debited, 0.5 arrived); earlier (Arbitrum One, BSC) the amount sent unchanged arrived less the fee (observed) |
| WhiteBIT | — | `main` | `POST /api/v4/main-account/withdraw-pay` | — | on top (`/withdraw-pay`) | `uniqueId` = the withdrawal id | `unique_id` or `uniqueId` in the rows of `POST /api/v4/main-account/history`: the read filtered by `unique_id`, then, if it lists none, the newest 100 USDT withdrawals without an id filter | `GET /api/v4/public/assets`, `GET /api/v4/public/fee` | verified live 2026-12-12 at `283d137` to `arrived`, fee on top (10 requested, 10 arrived, fee 1 debited on top) |

Mode detection and the source account's available USDT are those of [Transfers between
accounts](#transfers-between-accounts) (Phase B), and fail closed (`ACCOUNT_MODE_UNKNOWN`). WhiteBIT's fee is read
from the public fee list, whose entries are keyed `USDT (<network>)`: the private `POST /api/v4/main-account/fee`
does not document how it tells the networks of one ticker apart.

**WhiteBIT's history id field.** WhiteBIT's own sources disagree on the name of the history's id field, as a filter
and in the rows: `unique_id` on its documentation site ([Get deposit/withdraw
history](https://docs.whitebit.com/api-reference/account-wallet/get-deposit-withdraw-history), its OpenAPI document
`openapi/private/main_api_v4.yaml`, read 2026-12-12, last modified 2026-12-11, and the SDKs generated from it; the
name came from a bulk rename in its `docs` repository on 2026-03-18 that was partly reverted for other endpoints);
`uniqueId` in the repository `whitebit-exchange/api-docs` at commit `fc217867a35de12118319c1ced7b1ae126b328e8`
(`pages/private/http-main-v4.mdx` lines 1092 and 1152: `"uniqueId": null, // unique Id of deposit`), in WhiteBIT's Go
SDK (`module/account/main_account/history.go:20` and `:47`) and in ccxt 4.5.95 (`ts/src/whitebit.ts:3228`: `'id':
this.safeString (transaction, 'uniqueId')`). No source says what WhiteBIT does with a request field it does not know,
so no request carries `uniqueId`. fundkit reads the history with the documented `unique_id` filter; a row is the
withdrawal's when `unique_id` or `uniqueId` equals its id. When that answer lists no such row, fundkit reads the
history once more without an id filter (`transactionMethod` 2, `ticker` USDT, `limit` 100, `offset` 0: the newest 100
USDT withdrawals) and looks for the id there. More than one matching row in the read that found them is `unknown`.

**Bybit's withdrawal records.** A withdrawal whose Bybit id is known (the answer's `id`) is read with exactly one
request to `GET /v5/asset/withdraw/query-record` with `withdrawID`; its `nextPageCursor` is not followed. Bybit's
example answer carries a non-empty `nextPageCursor` even when it is complete, and a read that follows such a cursor
collects the same row once per page, up to its 10-page limit: in the owner's live check at `283d137` the read listed
the withdrawal 10 times and its status stayed `unknown`. After a lost answer, the history read
follows `nextPageCursor` up to 10 pages and ends as the end of the list when the cursor is empty, repeats a cursor of
the same read, or its page adds no row that was not already collected. In every read, rows with the same `withdrawId`
count once; two rows with one `withdrawId` that differ in status, amount, chain, address or transaction id are
`unknown` (not final: the next `withdraw_status` reads again). A record that `283d137` saved as `unknown` with the
Bybit id is resolved by the next `withdraw_status` under these rules.

**Live check of 2026-12-12.** What the owner's live check found (build `283d137` unless another build is named):

- OKX and KuCoin: verified live to `arrived` with earlier builds of Phase C (OKX account level 2, funding account,
  Arbitrum One: 1 USDT, fee 0.0021 on top, 1.0021 debited, 1 arrived; KuCoin Classic, `MAIN`, BNB Smart Chain: 5
  USDT, fee 1 on top, 6 debited, 5 arrived).
- WhiteBIT: verified live to `arrived`, fee on top: 10 requested, 10 arrived, fee 1 debited on top. (At `9c5b37f`,
  `withdraw_status` had not found an earlier WhiteBIT withdrawal; see "WhiteBIT's history id field" above.)
- MEXC: verified live to `arrived` with `deducted`: 0.5 requested, 0.51 debited, 0.5 arrived.
- Binance: verified live to `arrived` with `deducted`: 5 requested, 5.01 debited, 5 arrived.
- Bitget (Classic account, spot, BEP20): verified live to `arrived` with the earlier fee mode `unverified`: 5
  debited, 4.99 arrived, so Bitget takes the fee out of the amount sent; its record carries the fee as `-0.01`
  (fundkit reports it as `0.01`). The fee mode `deducted` is not verified live yet; a unified (UTA) Bitget account
  was not tested.
- Bybit (unified account, `FUND`, BSC): the request was accepted and the fee is on top (10 requested, 10.15
  debited). Reading its status up to `arrived` is fixed after that check ("Bybit's withdrawal records" above) and is
  not verified live yet.
- Gate (spot, BSC): not verified live. Requests were refused with `ADDRESS_NOT_USED` and then `INVALID_PARAM_VALUE`;
  nothing was debited. Gate's help article 103193 ([Gate help, page dated
  2026-12-08](https://www.gate.com/help/guide/deposit-withdrawa/103193)) says that API withdrawals need the
  Withdrawal Settings mode "Address Book Addresses Only" (a regular address must first have had one manual on-chain
  withdrawal) or "Verification-Exempt Addresses Only", and that a verification-exempt (trusted) address has a
  cooling-off period of up to 48 hours after it is added.
- Address book letter case (observed, not documented by Bitget): Bitget refused three requests with code 40938 while
  its address-book entry held the hot wallet's address in lowercase, and accepted the request after the entry was
  saved in the mixed-case (EIP-55) form fundkit sends. Bybit documents that the withdrawal address is case sensitive
  and must equal the address-book entry; it refused four requests with retCode 131002 while the entry was lowercase,
  and accepted the fifth after the entry was saved in the mixed-case form. Save the hot wallet in each exchange's
  address book exactly as fundkit reports it ([Withdrawal permissions and the hot-wallet
  address](secrets.md#withdrawal-permissions-and-the-hot-wallet-address)).

Not verified live: reading a Bybit withdrawal to `arrived`; Bitget with `deducted`, and a Bitget UTA account; Gate in
every mode; the other modes and networks of each exchange.

**Fee mode observed live.** Binance, MEXC and Bitget take the fee from the amount sent: with the amount sent
unchanged, the owner received `amount − fee` while the exchange debited `amount` (MEXC on Arbitrum One and BNB Smart
Chain and Binance on BNB Smart Chain, at `aa87c83` and `aaf68cc`; Bitget on BEP20 at `283d137`). So their fee mode
is `deducted`: fundkit sends `amount + fee` so that `amount` arrives. Sending `amount + fee` is verified live on
Binance and MEXC, not yet on Bitget. WhiteBIT and Bybit: the fee on top, as documented. Gate: not observed
(`unverified`).

**Plan and card.** `withdraw_prepare` holds with nothing planned when the figure sent (the amount, or `amount + fee`
in fee mode `deducted`) is below the exchange's minimum (`WITHDRAW_BELOW_MINIMUM`), the available USDT is less than `amount + fee` (`WITHDRAW_EXCEEDS_AVAILABLE`), or a read is
unreadable (`WITHDRAW_CONFIG_UNREADABLE`, `WITHDRAW_FEE_UNREADABLE`, `EXCHANGE_ERROR`, …). The card's first lines are
`Withdraw <amount> USDT from your <Exchange> <account> account to your hot wallet`, `Network: <label> · to <first
8>…<last 4> (your hot wallet)` and `<Exchange> fee: <fee> USDT on top (debits <amount + fee> USDT)` (the same in
fee mode `deducted`; for an unverified fee mode, Gate only (and a Bitget plan journaled by `283d137` or earlier): `<Exchange> fee: <fee> USDT; its documentation does not say whether it is added or taken from
the amount, so <amount> or <amount − fee> USDT arrives`). The details show the full address, the chain id, the token
contract, the plan id, the hash and the expiry, and end with `One withdrawal only. Declining or closing this card
sends nothing.` A declined or closed card makes the plan final (`declined`); a card without an answer leaves it
confirmable until it expires (`unanswered`); an expired plan opens no card (`expired`). None of them sends anything.

**Send.** After the approval, in this order: the expiry check (`PLAN_EXPIRED`); a fresh read of the mode
(`ACCOUNT_MODE_CHANGED`), the enabled flag (`WITHDRAW_DISABLED`), the chain (`WITHDRAW_CONFIG_CHANGED`), the fee (a fee
above the plan's, or in fee mode `deducted` any other fee than the plan's: `WITHDRAW_FEE_CHANGED`) and the available USDT (`WITHDRAW_EXCEEDS_AVAILABLE`); the hot-wallet address
check (`HOT_WALLET_CHANGED`, `HOT_WALLET_LOCKED`); the expiry again; the journal write; one call to the exchange. A
hold after the approval is final for the plan (`held`, nothing withdrawn). Records live in `withdrawals/`
(`wd-<32 hex>.json`), written with the same atomic, fsynced write as plans and transfers; one withdrawal at a time
per exchange, one call at a time per withdrawal (`WITHDRAWAL_BUSY`, `WITHDRAW_BUSY`). A journaled withdrawal is sent
at most once, across a second `withdraw_confirm` and an MCP restart. `fundkit inspect <withdrawalId>` prints its
record. Withdrawal records appear only in a withdrawal's `journalWarning`, never in a top-up's or a transfer's, and
theirs never in a withdrawal's.

**Outcome.**

- `refused`: a documented refusal code at the send; nothing was withdrawn, and the answer names the cause:
  `WITHDRAW_PERMISSION_MISSING` (with `permission`), `WITHDRAW_ADDRESS_NOT_ALLOWED` (with what to do on the
  exchange), `WITHDRAW_DISABLED`, `WITHDRAW_BELOW_MINIMUM`, `WITHDRAW_EXCEEDS_AVAILABLE`, `WITHDRAW_LIMIT_EXCEEDED`,
  `WITHDRAW_LOCKED`, and for other documented refusals `AMOUNT_TOO_PRECISE` or `WITHDRAW_REFUSED`. Each exchange's
  codes are listed in its adapter. A Bybit refusal also quotes Bybit's own `retMsg` in `exchangeText`, because one
  code can carry more than one documented cause: 131002 is documented both as "Parameter error" and as "Withdraw
  address chain or destination tag are not equal", and its answer says to check that the hot wallet is saved in
  Bybit's address book for that chain, as an entry for USDT on that network. A Gate answer with HTTP 400 and one of
  the labels `INVALID_PARAM_VALUE`, `INVALID_ARGUMENT`, `INVALID_REQUEST_BODY`, `MISSING_REQUIRED_PARAM`,
  `BAD_REQUEST`, `INVALID_PROTOCOL` is refused as `WITHDRAW_REFUSED` with the label as `exchangeCode`, and its
  `exchangeText` quotes Gate's own `message` (`<label>: Gate refused a parameter of the request (HTTP 400); Gate says
  "<message>"`), redacted like every exchange text. The same labels with another HTTP status, `DUPLICATE_REQUEST`,
  `ORDER_EXISTS` and every other label Gate's adapter does not list stay `unknown`.
- `pending`: the exchange accepted the withdrawal and its documented status is in progress; or it reports success
  while the arrival is not confirmed on chain: no hash yet, a transaction id that is not a 32-byte hash (an internal
  transfer text, quoted in the `note`), a transaction not mined yet, or a chain that could not be read. A pending
  withdrawal stays pending while the exchange cannot be read or does not list it yet; such an answer rests on no
  status read from the exchange and says why: its `message` names the latest check's reason (the exchange's history
  does not list the withdrawal yet, or the read failed, with the redacted reason), and the answer carries it as
  `lastCheck`, with `lastCheckResult` (`not_listed` or `read_failed`) and `lastCheckAt`; the earlier exchange text
  moves to `earlierExchangeText`. A later check that reads a status from the exchange replaces it. A record written
  by the build at commit `9c5b37f` holds `outcome.lastCheck` without `lastCheckResult`; its answer names that text.
- `failed`: a documented final failure status; the answer quotes the exchange's status and reason, and says the funds
  return only where the exchange documents it (WhiteBIT status 4).
- `arrived`: a documented final success status, and the transaction with the exchange's hash, read on the plan's
  network, succeeded and holds a USDT `Transfer` from the plan's token contract to the hot wallet; `arrivedAmount`
  comes from the chain and `exchangeFee` from the exchange's record.
- `unknown`: anything else: a lost answer, an HTTP 5XX, an undocumented code or status, no history row or more than
  one, a reverted transaction, or a hash that does not pay the hot wallet. It says where to check and never says
  that nothing was withdrawn. A row without the withdrawal's own id (Bybit, KuCoin) is evidence only when it cannot
  belong to another open withdrawal of the same exchange, network and amount.

Observed in the owner's live check (2026-12-12): Gate classic answered `ADDRESS_NOT_USED` ("Address never being used
in web console") before any send, and fundkit reported `WITHDRAW_ADDRESS_NOT_ALLOWED`; Binance accepted a withdrawal,
then rejected it (status 3, reason "Risk Control") and returned the funds, and fundkit reported `failed`; Bitget
Classic answered code 40938 ("Your account can only withdraw to addresses in the address book.") before any send, and
fundkit reported `WITHDRAW_ADDRESS_NOT_ALLOWED`; Bybit (UTA 2.0, `FUND`) answered code 131002 at the send, and no
withdrawal was created; Gate (spot, BSC) later answered `INVALID_PARAM_VALUE` and nothing was debited: fundkit
answered it as `unknown` then, and now answers it as `refused` with Gate's text (above).

Statuses: Binance 0, 2, 4 pending, 6 success, 3 failed. Bybit `SecurityCheck`, `Pending`, `MoreInformationRequired`
pending, `success`, `BlockchainConfirmed` success, `CancelByUser`, `Reject`, `Fail` failed. OKX 19, 17, 10, 0, 4, 5, 6,
8, 9, 12, 7, 1, 15, 16, -3 pending, 2 success, -2, -1 failed. Gate `REQUEST`, `MANUAL`, `EXTPEND`, `FAIL` (not final),
`VERIFY`, `PROCES`, `PEND`, `DMOVE`, `REVIEW` pending, `DONE` success once `block_number` is above 0, `CANCEL` failed.
Bitget `pending`, `success`, `fail`. KuCoin `PROCESSING`, `REVIEW`, `WALLET_PROCESSING`, `WAIT_RISK_MGT`,
`WAIT_TRM_MGT`, `ROLLBACKING`, `PRE_SUCCESS` pending, `SUCCESS` success, `FAILURE`, `RISK_MGT_REJECTED`,
`TRM_MGT_REJECTED`, `ROLLBACK` failed. MEXC 1–6 and 10 pending, 7 success, 8, 9 failed. WhiteBIT 1, 2, 5, 6, 10–17, 26
pending, 3, 7 success, 4 failed (the amount returns). Any other status is `unknown`.

## Hyperliquid and Aster

Spec "Hyperliquid and Aster in fundkit" (version 3, 0.3.0). Each of the two has an **exchange wallet** of its own, not
the hot wallet: only fundkit's signer process reads its key from Doppler ([Secrets](secrets.md#hyperliquid-and-aster-wallets)),
and the MCP process learns only its address. Aster needs a second key, the Aster API wallet's
(`ASTER_API_WALLET_PRIVATE_KEY`). Without a key it needs, every call for that exchange answers `CREDENTIALS_NEEDED`
naming the missing secret (`missingSecrets`), and nothing is planned, signed or sent; nobody is asked to paste a wallet key, and manual entry is refused
(`WALLET_KEY_NOT_ENTERED`). A secret added to Doppler later is found by the next call (a fresh signer reads it).

**What the signer signs, and nothing else** (every other request is refused with a code; nothing it writes holds a key):

| Key | Signs |
| --- | --- |
| hot wallet | an ERC-20 transfer of the network's USDT to an exchange deposit address or the Aster wallet; the Hyperliquid CCTP deposit on Arbitrum One, built entirely by the signer from the amount, the maximum fee (at most 1 USDC, below the amount) and the nonce, gas and fees |
| Hyperliquid wallet | `withdraw3` on Mainnet to the hot wallet only; no transfer |
| Aster wallet | an ERC-20 USDT transfer to the Aster vault of the network or to the hot wallet; the withdrawal `userSignature` (USDT, chain 56 or 42161, destination the Aster wallet); no Aster request |
| Aster API wallet | the Aster request signature (EIP-712 `AsterSignTransaction`, chain 1666) for `GET /fapi/v3/balance`, `GET /api/v3/account`, `POST /fapi/v3/aster/deposit-withdraw-history`, `POST /fapi/v3/aster/user-withdraw-info`, `POST /fapi/v3/aster/user-withdraw` and `POST /fapi/v3/asset/wallet/transfer`, each with its own parameters only |

Fixed values in code: Hyperliquid API `https://api.hyperliquid.xyz`; Circle attestation API `https://iris-api.circle.com`;
Arbitrum One USDC `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` (EIP-712 domain `USD Coin`, `2`, 42161) and
`CctpExtension` `0xA95d9c1F655341597C94393fDdc30cf3c08E4fcE`; HyperEVM (chain 999, CCTP domain 19) `CctpForwarder`
`0xb21D281DEdb17AE5B501F6AA8256fe38C4e45757` and `CoreDepositWallet` `0x6B9E773128f453f5c2C60935Ee2DE2CBc5390A24`; Aster
API `https://fapi.asterdex.com` and `https://sapi.asterdex.com`; Aster vaults `0x128463A60784c4D3f46c23Af3f65Ed859Ba87974`
(BSC) and `0x9E36CB86a159d479cEd94Fa05036f235Ac40E1d5` (Arbitrum One).

### Hyperliquid balances

Read without a key by the Hyperliquid wallet's address (`POST /info`): `userAbstraction`, then for `unifiedAccount` the
USDC `total` minus its `hold` in `spotClearinghouseState`, for `disabled` and `default` the `withdrawable` of
`clearinghouseState`. Any other mode (for example `portfolioMargin`) is `BALANCE_UNREADABLE` with the mode named, and
fundkit then tops up and withdraws nothing. `exchange_balances` gives `availableUSDC` and `transferableUSDC`, and
`transferNeeded: false`: Hyperliquid needs no transfer between accounts (`exchange_transfer` answers `notNeeded`).

### Hyperliquid top-up by Circle CCTP

One transaction from the hot wallet on Arbitrum One to `CctpExtension.batchDepositForBurnWithAuth`: the hot wallet's
USDC `ReceiveWithAuthorization` (to `CctpExtension`, valid from 0 to the signing time plus 15 minutes, a random 32-byte
nonce) and one burn of the same amount to HyperEVM (domain 19), `mintRecipient` and `destinationCaller` the
`CctpForwarder`, fast transfer (`minFinalityThreshold` 1000), the plan's maximum fee, and the 56-byte `hookData`
(`cctp-forward`, version 0, length 24, the Hyperliquid wallet, dex 0: perpetuals). Before the card fundkit reads
`GET /v2/burn/USDC/fees/3/19?forward=true&hyperCoreDeposit=true`: the plan's maximum fee is the `forwardFee.med` of the
entry with `finalityThreshold` 1000; a missing entry, a `minimumFee` other than 0 or a fee above 1 USDC refuses the
plan, and so does an amount below 2 USDC. The card shows one transaction, the amount, the maximum fee, the Hyperliquid
wallet and the amount credited at most (the amount minus the fee). After the card the fee is read again
(`CCTP_FEE_CHANGED` above the plan's). The deposit's call carries the signer's authorization, so its gas is not
estimated: fundkit signs with 400,000 gas (real deposits used about 176,000) and shows the most that can cost.

`topup_status` is `credited` only when **four proofs** agree: (1) the Arbitrum receipt shows success; (2) Circle
(`GET /v2/messages/3?transactionHash=`) reports `status` `complete` and `forwardState` `COMPLETE` with a `forwardTxHash`,
for a message that is this deposit (domain 19, the forwarder, this wallet's `hookData`, the plan's amount); (3) the
HyperEVM receipt of that hash shows success, one `MintAndForward` of `CctpForwarder` to the Hyperliquid wallet with
destination 0, and a `MessageReceived` nonce equal to Circle's `eventNonce`; (4) the wallet's
`userNonFundingLedgerUpdates` lists one `send` from `CoreDepositWallet` of the minted amount, from 5 seconds before to
120 seconds after the HyperEVM block time, that no other top-up record has claimed (the plan's record keeps its own
claim under `hyperCore`). The answer states the credited amount and the fee. A missing proof is `pending`, a
disagreeing one `unknown`, each with what Circle reports (`status`, `delayReason`, `forwardState`) and the state of each
proof (`proofs`); a reverted Arbitrum receipt that Circle lists nothing for is `failed`. fundkit never relays a CCTP
message itself.

### Hyperliquid withdrawal

One `withdraw3` action (`hyperliquidChain` Mainnet, destination the hot wallet, `time` in milliseconds as its nonce,
journaled as the record's `clientId` before the one POST). Hyperliquid takes its 1 USDC fee from the action's amount
(observed live: the ledger's `usdc` is what arrives), so fundkit sends the amount plus 1 USDC (fee mode `deducted`) and
the amount arrives; an amount of 1 USDC or less is refused. `{"status":"ok"}` is `pending`; `{"status":"err",...}` is
Hyperliquid's documented refusal (nothing withdrawn); anything else, or no answer, is `unknown`. `withdraw_status` finds
the ledger's `withdraw` entry whose `nonce` is `time` × 1000 (listed after finalisation, about 4 minutes), takes its
`hash` as the Arbitrum transaction, and is `arrived` only when that receipt shows a USDC `Transfer` to the hot wallet
(the amount from the receipt, the fee from the ledger entry).

### Aster balances and transfers

The deposit account is the spot account (`GET /api/v3/account` on sapi, USDT `free`); the trading account is the
perpetual account (`GET /fapi/v3/balance`, USDT `maxWithdrawAmount`). A transfer is one `POST
/fapi/v3/asset/wallet/transfer` (`kindType` `SPOT_FUTURE` or `FUTURE_SPOT`, `clientTranId` the transfer id's 32 hex
digits): `SUCCESS` is `done`, a documented error code `refused`, anything else `unknown`, and it stays `unknown`, because
Aster documents no lookup of a transfer: check the Aster transfer history for the `clientTranId`.

An account before its first deposit has no readable balance: Aster answers code -5050 (`This function can only be used
after deposit`), and the figure is `BALANCE_UNREADABLE` with a message that says so.

**Authorizing Aster requests.** Every request is signed with the key of the Aster API wallet
(`ASTER_API_WALLET_PRIVATE_KEY`), which fundkit requires: the owner creates and approves it on the Aster site for the
Aster wallet's account, with the withdrawal permission and an IP whitelist of this server. Aster answers a request of an
API wallet that the account did not approve with code -1000 (`No agent found`). The Aster wallet's key signs no request;
the withdrawal's `userSignature` is always the Aster wallet's.

### Aster top-up in two steps

Two transfers of the same amount on one network: step 1 from the hot wallet to the Aster wallet, step 2 from the Aster
wallet to the Aster vault of that network. The card shows both steps, both recipients and both network fees. Before the
card fundkit sends one signed `GET /fapi/v3/balance`: code -1000 refuses the plan (`ASTER_API_WALLET_NOT_APPROVED`,
nothing sent), because fundkit could not follow the credit; code -5050 (no deposit yet) does not; any other failed answer
refuses it as `EXCHANGE_ERROR`. Before
step 1 (at prepare and again after the card) fundkit reads the Aster wallet's BNB or ETH: when it does not cover step
2's estimated fee, nothing is sent (`INSUFFICIENT_GAS` names the wallet, the network and the amount). Each step is
journaled with its nonce reservation before it is signed, broadcast once and never sent again; step 2 lives in the
plan's record (`step2`), and the Aster wallet's nonces count across top-ups and withdrawals. Step 2 is signed only
after step 1's receipt shows success and the USDT `Transfer` of the amount to the Aster wallet: `topup_confirm` waits up
to 90 seconds for it (`step2` in its answer); otherwise `topup_status` performs step 2, once, when it sees that receipt
(also after a restart). The credit comes from `POST /fapi/v3/aster/deposit-withdraw-history`: the `DEPOSIT` entry whose
`txHash` is step 2's hash is `credited` for `SUCCESS` (naming the account, `spot` or `perp`), `pending` for
`PROCESSING`, `held` for `FAILED`, `unknown` for any other state.

### Aster withdrawal in two steps

Before the card fundkit reads `POST /fapi/v3/aster/user-withdraw-info`: the network's `withdrawFee` (shown as the
maximum fee; Aster documents no fee mode, so the amount is sent unchanged and the card says what may arrive) and the
limits (`perpMaxWithdrawAmount`, `chainLimit`, the remaining daily limit: `WITHDRAW_LIMIT`). Step 1 is one `POST
/fapi/v3/aster/user-withdraw` with `receiver` the Aster wallet, journaled before the POST. `withdraw_status` finds it in
the deposit-withdraw history by `withdrawId` (or, when the POST's answer was lost, by a history match), proves its
arrival with the receipt of its `txHash` (a USDT `Transfer` to the Aster wallet), and then performs step 2, once: an
ERC-20 transfer of the arrived amount from the Aster wallet to the hot wallet. The withdrawal is `arrived` only when
step 2's receipt shows the USDT `Transfer` to the hot wallet.

## Hold and refusal codes

Every hold gives a plain reason. A hold before anything was signed, or after a signature was discarded unjournaled,
says that nothing was sent (`nothingSent: true`). `nothingSent: true` means that this call sent nothing; it says
nothing about another plan's transaction. One hold does not: when the signed transaction could not be
journaled intact (`JOURNAL_WRITE_FAILED` or `JOURNAL_VERIFY_FAILED` once the record no longer reads back as the
plan's intact `prepared` record), the answer carries its `txHash` and `broadcastAttempted: false`, and no
`nothingSent`: fundkit never broadcast it and never signs that plan again. `topup_status` for a journaled
transaction (including its `CREDENTIALS_NEEDED` and its `unavailable` read errors) and `PLAN_CORRUPT` carry the
transaction hash (for `PLAN_CORRUPT`: as journaled, unverified, when it is readable) and never say that nothing was
sent.

A withdrawal hold or refusal says that nothing was withdrawn (`nothingWithdrawn: true`); a `pending`, `failed` or
`unknown` withdrawal never does ([Withdrawals to the hot wallet](#withdrawals-to-the-hot-wallet)).

| Code | Meaning |
| --- | --- |
| `UNKNOWN_EXCHANGE` | the exchange is not one of `binance`, `bybit`, `okx`, `gate`, `bitget`, `kucoin`, `mexc`, `whitebit`, `hyperliquid`, `aster` |
| `WALLET_KEY_NOT_ENTERED` | manual entry was asked for Hyperliquid or Aster: their wallet keys come from Doppler only; no card asks for a wallet key |
| `WALLET_NOT_CONFIGURED`, `WALLET_NOT_SEPARATE`, `WALLET_TRANSFER_REFUSED`, `RECIPIENT_REFUSED`, `DESTINATION_REFUSED`, `HYPERLIQUID_CHAIN_REFUSED`, `ASTER_REQUEST_REFUSED` | the signer refused: the wallet's key is not in the Doppler config; the wallet's key is the hot wallet's or another exchange wallet's; the Hyperliquid wallet signs no transfer; the Aster wallet pays only the Aster vault of the network or the hot wallet; withdraw3 goes only to the hot wallet and an Aster withdrawal only to the Aster wallet; withdraw3 is for Mainnet only; the Aster request is not one of the listed requests with their parameters, or is to be signed with another key than the Aster API wallet's. Nothing was signed ([Hyperliquid and Aster](#hyperliquid-and-aster)) |
| `CCTP_FEE_TOO_HIGH`, `CCTP_AMOUNT_NOT_ABOVE_FEE` | the signer refused a CCTP deposit with a maximum fee above 1 USDC, or an amount that does not exceed it; `CCTP_AMOUNT_NOT_ABOVE_FEE` also holds a plan |
| `CCTP_FEE_UNREADABLE`, `CCTP_FEE_REFUSED`, `CCTP_FEE_CHANGED`, `CIRCLE_UNAVAILABLE` | the Circle fee read failed, has no single fast-transfer entry or no whole forwardFee.med; the entry has a minimumFee other than 0 or a fee above 1 USDC; after the card the fee is above the plan's maximum (not signed, still confirmable); the Circle API could not be read |
| `BALANCE_UNREADABLE` | Hyperliquid's balance is not read in this account mode (only unifiedAccount, disabled and default are); the mode is named; no top-up and no withdrawal in that mode. Aster: the account has had no deposit yet (code -5050) |
| `ASTER_API_WALLET_NOT_APPROVED` | Aster answered code -1000 (`No agent found`) to the balance read before the card of a top-up: the API wallet is not approved for the account; no plan, nothing sent ([Troubleshooting](troubleshooting.md#aster-answers--1000-or--5050)) |
| `TRANSFER_NOT_NEEDED` | Hyperliquid needs no transfer between accounts; nothing was moved |
| `WITHDRAW_LIMIT` | an Aster withdrawal plus its fee is above Aster's perpMaxWithdrawAmount, chainLimit or remaining daily limit (user-withdraw-info); nothing withdrawn |
| `ASTER_WALLET_CHANGED` | the signer's Aster wallet is not the plan's (or is refused): step 2 is not signed |
| `TOO_MANY_REQUESTS`, `INVALID_MESSAGE`, `UNSUPPORTED_OPERATION`, `ILLEGAL_CHARS`, `TOO_MANY_PARAMETERS`, `MANDATORY_PARAM_EMPTY_OR_MALFORMED`, `UNKNOWN_PARAM`, `UNREAD_PARAMETERS`, `PARAM_EMPTY`, `PARAM_NOT_REQUIRED`, `BAD_ASSET`, `BAD_ACCOUNT`, `BAD_PRECISION`, `WITHDRAW_NOT_NEGATIVE`, `INVALID_PARAMETER`, `BAD_API_KEY_FMT`, `BALANCE_NOT_SUFFICIENT`, `CROSS_BALANCE_INSUFFICIENT`, `AMOUNT_MUST_BE_POSITIVE`, `INVALID_CLIENT_TRAN_ID_LEN` | not fundkit codes: the names of Aster's documented error codes that fundkit takes as a refusal (`exchangeCode` holds the number) |
| `SPOT_FUTURE`, `FUTURE_SPOT` | not fundkit codes: Aster's `kindType` of a transfer to and from the perpetual account |
| `HYPERLIQUID_WALLET_PRIVATE_KEY`, `HYPERLIQUID_WALLET_EVM_ADDRESS`, `ASTER_WALLET_PRIVATE_KEY`, `ASTER_WALLET_EVM_ADDRESS`, `ASTER_API_WALLET_PRIVATE_KEY`, `ASTER_API_WALLET_EVM_ADDRESS`, `FUNDKIT_RPC_HYPEREVM` | not codes: the Doppler names of the exchange wallets ([Secrets](secrets.md#hyperliquid-and-aster-wallets)) and the HyperEVM RPC variable ([Environment](#environment)) |
| `AMOUNT_INVALID`, `AMOUNT_NOT_POSITIVE` | the amount is not a plain positive decimal such as `2` or `10.5` |
| `AMOUNT_TOO_PRECISE` | a non-zero digit beyond the decimal places the token has (18 on BSC, 6 on Arbitrum); trailing zeros are accepted. For a withdrawal also beyond the exchange's documented withdrawal precision or step, or `refused` by the exchange's documented precision code |
| `NETWORK_UNSUPPORTED` | the named network is not `bsc` or `arbitrum` |
| `DEPOSIT_DISABLED` | the named network's USDT deposit is disabled or busy on the account |
| `DEPOSIT_FLAG_UNREADABLE` | the exchange's deposit flag for a network is unreadable (Binance `depositEnable` or `busy` not the JSON boolean `true`/`false`; Bybit `chainDeposit` not the JSON string `"0"`/`"1"`, a JSON number included; OKX `canDep`, KuCoin `isDepositEnabled`, MEXC `depositEnable`, WhiteBIT `can_deposit` not the JSON boolean `true`/`false`; Bitget `rechargeable` not `true`/`false` or `"true"`/`"false"`; Gate `is_disabled`, `is_deposit_disabled` or `is_tag` not the integer `0`/`1`); it names the network and the field. Only the documented disabled value skips a network in the default choice |
| `NO_NETWORK_ENABLED` | without a named network: no supported network is usable on the account (each is named with why: not listed, disabled or busy). A network the account does not list is skipped like a disabled one; a read failure or malformed data still holds |
| `NETWORK_NOT_LISTED`, `AMBIGUOUS_ROWS`, `BAD_RESPONSE`, `WRONG_CHAIN`, `WRONG_COIN` | the exchange's answer is missing, ambiguous, malformed (a list that is not a list of records, a field of another JSON type than documented; see [Exchange field types](#exchange-field-types)) or for something else (Binance's deposit address list row must name the address space `ETH`, which Binance documents for every EVM network) |
| `CONTRACT_MISMATCH` | the exchange's USDT contract for the network is not the table's |
| `MEMO_REQUIRED`, `MEMO_FLAG_UNREADABLE` | the exchange requires a memo/tag on that network (Binance: the network row's `withdrawTag` is `true`, or the address row has a `tag`; Bybit: `tagDeposit` is set; Gate: the chain's `is_tag` is 1, or the address row has a `payment_id`), or Binance's `withdrawTag` is not `true`/`false` |
| `READS_DISAGREE` | the two deposit address reads disagree |
| `DEPOSIT_ADDRESS_MISSING` | the account has no USDT deposit address on that network yet (OKX, Bitget, KuCoin, MEXC; also an address Gate failed to obtain): open the exchange's deposit page for USDT on that network once, then prepare again. fundkit never creates one through the API |
| `ADDRESS_INVALID`, `ADDRESS_CHECKSUM`, `ADDRESS_ZERO`, `ADDRESS_IS_CONTRACT`, `ADDRESS_IS_HOT_WALLET` | the deposit address is not a usable EVM recipient |
| `DEPOSIT_MINIMUM_UNREADABLE` | the exchange publishes a minimum that is not a decimal string (a JSON number, which may have lost digits when the response was parsed, an exponent form, anything else); fundkit never converts it. The JSON type is the one in the raw HTTP response: fundkit records it while ccxt parses the response, because ccxt turns every number of a response holding an integer above 2^53 into a string |
| `BELOW_DEPOSIT_MINIMUM` | the amount is below the exchange's published deposit minimum (compared exactly, at any number of decimal places) |
| `BELOW_DEPOSIT_DUST`, `DEPOSIT_DUST_UNREADABLE` | Binance publishes no `depositMin` but a `depositDust` on the network row: the amount is at or below it, or it is not a decimal string (a JSON number included). `depositDust` has no documented meaning, so it is never shown as the minimum; the plan and the card show it as the dust threshold |
| `KEY_CANNOT_READ`, `KEY_NOT_MAIN_ACCOUNT`, `EXCHANGE_ERROR` | the exchange key cannot do the reads (the message names the permission it needs; on the slice-2 exchanges also a wrong key, secret or passphrase and the IP whitelist), or the exchange call failed |
| `CREDENTIALS_NEEDED` | the exchange has no API credentials in this session (with `choiceStep`); Hyperliquid and Aster: a wallet key is missing or refused, named in `missingSecrets` (for Aster also `ASTER_API_WALLET_PRIVATE_KEY`) |
| `HOT_WALLET_LOCKED` | no Doppler session, or the signer is not running |
| `RPC_UNAVAILABLE`, `RPC_WRONG_CHAIN` | the chain could not be read, or the RPC serves another chain |
| `DECIMALS_MISMATCH` | the token's on-chain decimals differ from the table |
| `INSUFFICIENT_BALANCE` | the amount is above the hot wallet's on-chain USDT balance |
| `INSUFFICIENT_GAS` | the hot wallet holds less BNB/ETH on the plan's network than the network fee may cost; the message names the balance, the fee and the coin. At `topup_prepare`: no plan is made. At `topup_confirm` (the native coin read again just before signing): `nothingSent: true`, nothing signed, the nonce reservation cleared, the plan stays confirmable until it expires (see [Network fee](#network-fee)) |
| `PLAN_UNKNOWN`, `PLAN_CORRUPT`, `PLAN_EXPIRED`, `PLAN_NOT_SENT` | no such plan; a journal record that is not intact (`status: "unknown"`, `possiblySent: true`, the hash as journaled, `verified` and `damagedFields`; see [Damaged journal records](#damaged-journal-records)); an expired plan (also checked immediately before signing, after every read, wait and estimate); a status query for an intact plan never signed (with its `state`) |
| `CARD_DECLINED` | the owner declined or dismissed the card (final for the plan) |
| `CARD_NO_ANSWER` | the card got no answer before the plan expired, the client could not show it (transport error), or the client cancelled or timed out the `topup_confirm` call before the answer; not a decline: the plan stays confirmable until it expires |
| `ELICITATION_UNSUPPORTED` | the MCP client cannot show the card |
| `ADDRESS_CHANGED` | the deposit address re-read after approval differs from the plan (final) |
| `HOT_WALLET_CHANGED` | the signer's address is not the plan's hot wallet (final; for a withdrawal: checked just before the send, nothing withdrawn) |
| `CONFIRM_IN_PROGRESS` | another confirm of the same plan is running and has not journaled a transaction yet (no hash); this call sent nothing. Once the transaction is journaled, a repeat confirm returns its hash |
| `WALLET_BUSY` | the hot wallet's lock on that chain stayed held for 30 s (normally by another confirm; the message names the lock file and its pid; `unblock` points to [A wallet lock that will not clear](troubleshooting.md#a-wallet-lock-that-will-not-clear)), or another plan on that wallet and chain still holds an unused nonce reservation while a confirmation of that plan is running (the message names it; `unblock` points to the same section, which covers a plan's lock too); nothing signed, the plan stays confirmable |
| `EARLIER_TRANSFER_UNRESOLVED` | another plan's intact journaled transaction from the same wallet on the same chain has a nonce the chain has not used yet (`blockingPlan`: its plan id, hash, nonce, state, explorer link); nothing signed, the plan stays confirmable; `unblock` points to [Unblocking a held wallet](troubleshooting.md#unblocking-a-held-wallet) |
| `DUPLICATE_TRANSACTION` | the signed transaction is already journaled for another plan, or is the one a damaged record names (its hash as journaled or of its signed bytes); this confirm sent nothing (`nothingSent: true`): the signature is discarded, never journaled or sent. The identical transaction may already have been sent under the damaged record (or under the other plan) |
| `GAS_ESTIMATE_FAILED` | not sent: the fee estimate failed (at `topup_prepare`: no plan is made; at `topup_confirm`: before the broadcast attempt), said in plain words (e.g. too little BNB/ETH for the network fee). A refusal at or after the broadcast attempt is not a hold: it is `status: "unknown"` with the hash and the node's own words (see [Network fee](#network-fee)) |
| `PLAN_CHANGED` | when the signed transaction was about to be journaled, the plan's record no longer held the nonce this confirm reserved: the signature was discarded (never journaled or broadcast), nothing sent; call `topup_confirm` again before the plan expires |
| `JOURNAL_WRITE_FAILED`, `JOURNAL_VERIFY_FAILED` | a journal record could not be written durably (write, fsync or rename failed), or did not read back exactly as written. Before signing, or when the record still reads back as the plan's intact `prepared` record: nothing sent (`nothingSent: true`). After signing otherwise: the signed transaction was never broadcast (`broadcastAttempted: false`, its `txHash`, no `nothingSent`), the plan is never signed again, and a damaged record blocks that plan (`unblock`) |
| `BROADCAST_UNKNOWN`, `BROADCAST_UNACKNOWLEDGED` | not holds: the journaled `failure.code` of a broadcast whose outcome is unknown (the node answered an error or the connection failed; the node answered something other than the transaction's own hash). The answer is `status: "unknown"` with the hash, never "nothing sent" |
| `READ_FAILED`, `RPC_RECEIPT_MISMATCH`, `RPC_TRANSACTION_MISMATCH`, `HISTORY_INCOMPLETE` | under `unavailable` in `topup_status`: a read failed without a code of its own; this node's receipt or transaction for the hash carries another or a malformed hash (its evidence is not used); the exchange deposit history search did not complete (see [Deposit lookup](#deposit-lookup)) |
| `SIGNED_TX_MISMATCH`, `UNEXPECTED_ERROR` | an internal check failed; nothing sent (after the signed transaction was journaled, `UNEXPECTED_ERROR` is its journaled `failure.code` and the answer is `status: "unknown"` with the hash) |
| `SIGNER_EXITED`, `SIGNER_TIMEOUT`, `SIGNER_FAILED`, `SIGN_FAILED`, `CHAIN_NOT_CONFIGURED`, `TOKEN_NOT_CONFIGURED` | the signer process exited, did not answer in time, or refused (a chain id or token it is not configured for, a signing failure); nothing signed is kept, nothing sent |
| `WALLET_ADDRESS_MISMATCH` | `HOT_WALLET_EVM_ADDRESS` in the Doppler config is not the address of `HOT_WALLET_PRIVATE_KEY` (the message names both addresses, or says the value is not an address without repeating it); the signer signed nothing, nothing sent, the plan stays confirmable. Correct the Doppler config, then restart fundkit: the signer reads Doppler only when it starts |
| `BAD_REQUEST`, `BAD_WALLET` | a malformed request (to the signer, the intake process or `fundkit_credentials`), or a wallet lock asked for without a chain id and address (a fundkit bug); nothing sent |
| `TOKEN_FORMAT`, `TOKEN_REJECTED`, `TOKEN_DROPPED`, `MISSING_SECRETS`, `KEY_MALFORMED`, `DOPPLER_UNAVAILABLE`, `DOPPLER_TIMEOUT`, `DOPPLER_RATE_LIMITED`, `DOPPLER_BAD_RESPONSE`, `DOPPLER_UNEXPECTED_SECRETS`, `DOPPLER_API_REFUSED`, `DOPPLER_VALUE_REFUSED`, `DOPPLER_ERROR` | the Doppler Service Token or a Doppler secret could not be used: the token is malformed, rejected or no longer held; a secret is missing, malformed, unexpected or refused (`DOPPLER_VALUE_REFUSED`: a value that does not have an exchange key's format, named, never its value; the other exchanges' keys are kept, and only a refusal of the request's own exchange is the answer); Doppler is unreachable, slow, rate-limited or answered something unusable; `FUNDKIT_DOPPLER_API` is not a loopback test server; or another Doppler failure |
| `ACCOUNT_MODE_UNKNOWN` | the exchange's account mode could not be read, or is not one in [Transfers between accounts](#transfers-between-accounts): no transfer, and for a Bitget or KuCoin top-up (or a plan with `thenToTrading`, the default) no plan; nothing moved or sent |
| `TRANSFER_EXCEEDS_AVAILABLE`, `TRANSFER_NOTHING_AVAILABLE` | the amount is more than the deposit account's available USDT (`to_trading`) or the transferable figure (`to_deposit`), read just before the call; or `"max"` is zero. Nothing moved |
| `TRANSFER_AVAILABLE_UNREADABLE` | the available or transferable figure is not an exact decimal (a JSON number, missing, malformed; KuCoin's `maxWithdrawAmount`, MEXC's `availableBalance` or `cashBalance` not a non-negative JSON number in plain decimal or exponent syntax). Nothing moved; in `exchange_balances` it names only that figure |
| `TRANSFER_BORROWED` | Binance Portfolio Margin: USDT is borrowed, so nothing is moved out of the trading account |
| `TRANSFER_DIRECTION_INVALID` | `direction` is not `to_trading` or `to_deposit` |
| `TRANSFER_BUSY`, `TRANSFER_EXISTS` | another transfer on that exchange holds the transfer lock; or the transfer id is already journaled (never sent again). Nothing moved |
| `TRANSFER_PERMISSION_MISSING` | `refused`: the exchange answered its documented missing-permission code; `permission` names it ([Transfer permissions](secrets.md#transfer-permissions); MEXC's is `SPOT_TRANSFER_WRITE`). Nothing moved |
| `SPOT_TRANSFER_WRITE` | not a fundkit code: the MEXC permission named by `TRANSFER_PERMISSION_MISSING` |
| `TRANSFER_REFUSED` | `refused`: the exchange answered a documented refusal (insufficient balance, transfers disabled, a failed status). Nothing moved |
| `TRANSFER_SOURCE_UNKNOWN` | the automatic transfer of a Binance plan: the deposit record does not say which wallet it credited (`walletType` 0 or 1); of a KuCoin Classic plan: the deposit address's `to` (recorded in the plan) is not `MAIN`, `TRADE` or `CONTRACT` in any letter case, or is missing. Journaled as its outcome, nothing moved |
| `TRANSFER_SOURCE_UNSUPPORTED` | `exchange_transfer` with `from: "spot"` on another exchange than KuCoin, on a KuCoin unified (UTA) account, or with `direction: "to_deposit"`, or with another `from` value: not sent, nothing moved |
| `TRANSFER_UNKNOWN`, `TRANSFER_CORRUPT` | no such transfer id; a transfer record that fails its checks (`status: "unknown"`: it may have moved funds; see [A damaged transfer record](troubleshooting.md#a-damaged-transfer-record)) |
| `WITHDRAW_DISABLED` | the exchange reports USDT withdrawals on the named network disabled (at `withdraw_prepare`), or after the approval; `refused`: the exchange answered its documented closed-withdrawal code. Nothing withdrawn |
| `WITHDRAW_CONFIG_UNREADABLE` | a withdrawal configuration field (the enabled flag, the minimum, the precision) is not of its documented form; nothing planned or sent |
| `WITHDRAW_FEE_UNREADABLE` | the withdrawal fee is not one fixed readable figure (a percentage or extra part that is not absent, empty or zero; a fee that is not a decimal string); nothing planned or sent |
| `WITHDRAW_BELOW_MINIMUM` | the amount is below the exchange's withdrawal minimum; `refused`: the exchange answered its documented minimum code. Nothing withdrawn |
| `WITHDRAW_EXCEEDS_AVAILABLE` | the source account's available USDT is less than `amount + fee`; `refused`: the exchange answered its documented balance code. Nothing withdrawn |
| `WITHDRAW_FEE_CHANGED`, `WITHDRAW_CONFIG_CHANGED`, `ACCOUNT_MODE_CHANGED` | after the approval: the fee is above the plan's, the exchange names another chain, or the account mode changed; the plan is final (`held`), nothing withdrawn |
| `WITHDRAW_PERMISSION_MISSING`, `WITHDRAW_ADDRESS_NOT_ALLOWED`, `WITHDRAW_LIMIT_EXCEEDED`, `WITHDRAW_LOCKED`, `WITHDRAW_REFUSED` | `refused` by a documented code: the key lacks the withdrawal permission or this server's IP (`permission` names it); the exchange does not accept the hot-wallet address yet (address book, whitelist, verified address, new-address wait: [Withdrawal permissions and the hot-wallet address](secrets.md#withdrawal-permissions-and-the-hot-wallet-address)); a withdrawal limit; a lock after a security change; another documented refusal. Nothing withdrawn |
| `WITHDRAW_HELD` | the code of a `held` withdrawal whose record names none |
| `WITHDRAWAL_UNKNOWN`, `WITHDRAWAL_CORRUPT` | no such withdrawal id; a withdrawal record that fails its checks (`status: "unknown"`: it may have been sent; see [A damaged withdrawal record](troubleshooting.md#a-damaged-withdrawal-record)) |
| `WITHDRAWAL_BUSY`, `WITHDRAW_BUSY` | another call holds this withdrawal (its card may be open), or another withdrawal of the exchange is being sent (after the approval: final, nothing withdrawn) |
| `SPOT_WITHDRAW_WRITE` | not a fundkit code: the MEXC permission named by `WITHDRAW_PERMISSION_MISSING` |
| `WALLET_PROCESSING` | not a fundkit code: a KuCoin withdrawal status (pending) |
| `VALUE_REFUSED`, `FILE_PATH`, `FILE_MISSING`, `FILE_STALE`, `FILE_UNSAFE`, `FILE_EMPTY`, `FILE_NOT_CONSUMED`, `STEP_UNKNOWN`, `STEP_USED`, `STEP_CANCELLED`, `STEP_EXPIRED`, `INTAKE_FAILED` | a private card's value or file was refused (a refused value's file is left in place: a path that is not the host's absolute path, a missing, older-than-the-step, unsafe or empty file, a file that changed or disappeared before fundkit could remove it), the card is unknown, already used, cancelled or expired, or the intake process failed |

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `FUNDKIT_STATE_DIR` | `${XDG_STATE_HOME:-$HOME/.local/state}/fundkit/v2` | the plan, transfer and withdrawal journal (`plans/`, `transfers/`, `withdrawals/`) |
| `FUNDKIT_RPC_BSC` | `https://bsc-dataseed.bnbchain.org` | BNB Smart Chain RPC |
| `FUNDKIT_RPC_ARBITRUM` | `https://arb1.arbitrum.io/rpc` | Arbitrum One RPC |
| `FUNDKIT_RPC_HYPEREVM` | `https://rpc.hyperliquid.xyz/evm` | HyperEVM RPC, read only (the proofs of a Hyperliquid top-up) |
| `FUNDKIT_DOPPLER_API` | `https://api.doppler.com` | tests only: a loopback fake Doppler (any other value is refused) |
