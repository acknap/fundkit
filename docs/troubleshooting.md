# Troubleshooting

What the owner does when fundkit holds a wallet or a plan and cannot resolve it by itself. Tool results point
here by section name (`unblock`). Every hold and refusal code is listed in
[Hold and refusal codes](reference.md#hold-and-refusal-codes).

- [Too little BNB or ETH for the network fee](#too-little-bnb-or-eth-for-the-network-fee)
- [Unblocking a held wallet](#unblocking-a-held-wallet)
- [A wallet lock that will not clear](#a-wallet-lock-that-will-not-clear)
- [A damaged journal record](#a-damaged-journal-record)
- [A damaged transfer record](#a-damaged-transfer-record)
- [A Binance deposit that is not unlocked yet](#a-binance-deposit-that-is-not-unlocked-yet)
- [USDT in the KuCoin spot account](#usdt-in-the-kucoin-spot-account)
- [A withdrawal that is unknown or pending](#a-withdrawal-that-is-unknown-or-pending)
- [A damaged withdrawal record](#a-damaged-withdrawal-record)
- [Credentials asked for again](#credentials-asked-for-again)
- [A Hyperliquid top-up that stays pending](#a-hyperliquid-top-up-that-stays-pending)
- [An Aster top-up between its steps](#an-aster-top-up-between-its-steps)
- [An Aster withdrawal between its steps](#an-aster-withdrawal-between-its-steps)
- [Aster answers -1000 or -5050](#aster-answers--1000-or--5050)

## Too little BNB or ETH for the network fee

`topup_prepare` answers `INSUFFICIENT_GAS` when the hot wallet holds less BNB (BNB Smart Chain) or ETH (Arbitrum
One) than the network fee the transfer may cost; the message names the balance, the fee and the coin, and no
plan is made. `topup_confirm` answers the same code, with `nothingSent: true`, when the native coin was withdrawn
after the plan was made; nothing is signed and the plan stays confirmable until it expires. In both cases the
owner sends some BNB or ETH to the hot wallet on that network, then prepares the plan again (or, for a plan that
has not expired, calls `topup_confirm` again). fundkit never tops up the native coin by itself. How the fee is
estimated: [Network fee](reference.md#network-fee).

## Unblocking a held wallet

fundkit never re-sends, re-signs or replaces a journaled transaction, so a
transaction that was signed but never mined (for example the node refused it because the wallet had too little
BNB/ETH for the fee) keeps its nonce unused, and every later plan from that wallet on that chain holds
`EARLIER_TRANSFER_UNRESOLVED` (`blockingPlan` names the plan, hash, nonce and explorer link) until that nonce is
used on chain. To unblock it, the owner:

1. Calls `topup_status` for the blocking plan and opens its explorer link. If the transaction is mined, the hold
   has already ended: call `topup_confirm` for the held plan again (or prepare a new one).
2. Adds BNB (BSC) or ETH (Arbitrum) to the hot wallet if the fee was the problem.
3. Uses the nonce, in one of two ways:
   - **Send the approved transfer itself**, only when fundkit reports the blocking plan's record as intact.
     First run the read-only command `fundkit inspect <planId>` (`node bin/fundkit.mjs inspect <planId>` with
     the same `FUNDKIT_STATE_DIR`): it changes nothing, and for an intact record it prints `"intact": true`,
     the fields fundkit verified in the signed transaction (`verified`: signer, network and chain id, nonce,
     token contract, recipient, amount, hash) and the signed bytes (`signedTransaction`). Check that the
     signer is the hot wallet, the nonce is the one `blockingPlan` names, and the token, recipient and amount
     are the plan's, and that the exchange still shows that deposit address for that network. Only then submit
     exactly `signedTransaction`, for example with `cast publish --rpc-url <the chain's RPC URL>
     <signedTransaction>` (Foundry) or a block explorer's "broadcast transaction" page. It sends the planned
     amount to the planned address with the journaled nonce and hash, so `topup_status` of that plan then
     follows it to the credit. If `inspect` prints `"intact": false` (exit code 3), it prints what
     `topup_status` reports for that record (`possiblySent: true`, the plan fields that passed their checks
     under `verified`, which describe the intended payment and are no proof of what was signed or executed,
     `damage`, `damagedFields`, and the hash as journaled, unverified) and no signed bytes: do not take any
     from the file; follow [A damaged journal record](#a-damaged-journal-record) instead. `inspect` never creates
     the state directory or anything in it.
   - **Cancel it.** In the owner's wallet app, send any transaction from the hot wallet with that nonce (for
     example 0 BNB/ETH to the wallet itself, with the nonce set by hand). Once that transaction is mined (check
     it on the explorer), the approved transfer can never be mined; until then either may be.
     `topup_status` of the old plan then stays `unknown` (the nonce has moved on).
4. Calls `topup_confirm` for the held plan again before it expires, or prepares a new plan.

## A wallet lock that will not clear

A confirm holds the wallet+chain lock file
`$FUNDKIT_STATE_DIR/locks/wallet-<chain id>-<wallet address>.lock` (the address in lower case) only while it
signs and broadcasts. The file names its owner: the pid, a random nonce and, on Linux, the owner's start time
(field 22 of `/proc/<pid>/stat`). A lock whose process has exited, or whose pid now belongs to a process with
another start time (the pid was reused), is reclaimed by the next confirm. A lock without a start time (written by
fundkit up to commit `670d068`, or where `/proc` is not available) whose pid is running cannot be told apart from
a live confirmation, so `WALLET_BUSY` keeps naming the lock file and its pid. Then the owner:

1. Makes sure no fundkit confirmation is running: no other `fundkit mcp` process, and no `topup_confirm` call
   waiting for a card.
2. Checks the process the lock names: `ps -p <pid> -o pid,lstart,args`. If it is a fundkit process, waits for it
   (or stops that MCP client); the lock clears when it ends.
3. If that pid is not fundkit (or no longer runs), removes the lock file: `rm "$FUNDKIT_STATE_DIR/locks/<file>"`.
   The same applies to a plan's lock `$FUNDKIT_STATE_DIR/plans/<planId>.json.lock` behind
   `CONFIRM_IN_PROGRESS`. Never remove a lock while a fundkit confirmation may be running.
4. Calls `topup_confirm` again.

## A damaged journal record

A damaged record in `$FUNDKIT_STATE_DIR/plans/` blocks only its own plan: fundkit
never signs or broadcasts that plan again, answers it as possibly sent (`PLAN_CORRUPT`), and lists it in the
`journalWarning` of every top-up result. fundkit never resolves it by itself and never deletes or rewrites a
damaged record. The owner:

1. Calls `topup_status` for each damaged plan (a file not named as a plan: read its entry in `journalWarning`).
   The answer gives the transaction hash as journaled (`txHash`) with its explorer link, or `explorers` on every
   network, the fields that passed their checks and the damaged fields. A record may keep
   only its transaction hash (its signed transaction is missing or unreadable): that hash never gets a receipt if
   the transaction never reached the network.
2. Checks the recorded hash on the explorer before acting on it: it is not verified. Being mined proves nothing
   by itself, since a reverted transaction is mined too. The transfer went out only if the explorer shows the
   transaction succeeded (status success, not reverted) and a USDT `Transfer` event from the hot wallet to the
   plan's deposit address for the plan's amount. Whether the exchange credited it is checked separately: the
   owner reconciles it in the exchange's deposit history (its website, or its deposit list), looked up by the
   hash, since `topup_status` answers a damaged plan with `PLAN_CORRUPT` at once, and keeps the hash. A reverted transaction moved no USDT for that nonce. If the explorer shows nothing, the payment may
   still be mined later (a signed transaction that no node shows now can be passed on by any node or
   relay that received it while its nonce is unused) or never. Nothing in a damaged record is verified, so the
   owner never publishes anything from it (its signed bytes may not be the approved transfer).
3. Moves the file out of `plans/` and keeps it, for example
   `mkdir -p "$FUNDKIT_STATE_DIR/set-aside" && mv "$FUNDKIT_STATE_DIR/plans/<file>" "$FUNDKIT_STATE_DIR/set-aside/"`.
   fundkit reads only `plans/`, so the warning ends. A moved plan is no longer known to `topup_status`; the owner
   follows that transfer on the explorer and at the exchange.

## A damaged transfer record

A damaged record in `$FUNDKIT_STATE_DIR/transfers/` (unreadable, a field of the wrong form, or a file not named
`tr-<32 hex digits>.json`) is listed in the `journalWarning` of every transfer result (`exchange_balances`,
`exchange_transfer`, `exchange_transfer_status`), never in a top-up's. fundkit never sends that transfer and never
deletes or rewrites the file. It may have moved funds, so the owner:

1. Runs `node bin/fundkit.mjs inspect <transferId>` (or reads the entry in `journalWarning`): it shows the damage
   and the fields as written (unverified: exchange, direction, amount, accounts, time).
2. Checks the exchange's own transfer history for that exchange, direction, amount and time.
3. Moves the file out of `transfers/` and keeps it, for example
   `mkdir -p "$FUNDKIT_STATE_DIR/set-aside" && mv "$FUNDKIT_STATE_DIR/transfers/<file>" "$FUNDKIT_STATE_DIR/set-aside/"`.


## A Binance deposit that is not unlocked yet

Binance credits a deposit first with status 6, "credited but cannot withdraw", and unlocks it later (status 1). In
the owner's funding run of 2026-12-13 that took about 30 to 40 minutes. Meanwhile `topup_status` answers `credited`
with `depositLocked: true` and says in its `message` that Binance has not unlocked the deposit yet; with the plan's
automatic transfer, `then.status` is `waitingUnlock`: nothing is sent and nothing is journaled. The owner:

1. Calls `topup_status` again later. The first call that sees status 1 sends the automatic transfer once and
   reports it under `then`.
2. Does not move the USDT by hand meanwhile. In that run, a `MAIN_UMFUTURE` transfer sent at status 6 was answered
   with code `331020`, which Binance does not document, moved nothing and left no history record (observed once);
   fundkit reports such a code `unknown` and quotes Binance's `msg` in `exchangeText`. If one is `unknown`, check
   the Binance transfer history and the balances before any new transfer.

## USDT in the KuCoin spot account

In a KuCoin Classic account a deposit address credits the account its `to` names, per chain: the owner's funding
run of 2026-12-13 saw `CONTRACT` (Futures) for Arbitrum One and `TRADE` (Spot) for BSC. The automatic transfer
after a top-up moves the credited amount from that account (`TRADE` → `CONTRACT`); a `to` that is not `MAIN`,
`TRADE` or `CONTRACT` is held (`TRANSFER_SOURCE_UNKNOWN`, nothing sent). USDT already in the Spot account, for
example from a top-up before this build, the owner moves with `exchange_transfer` `{exchange: "kucoin", direction:
"to_trading", amount: "<amount>", from: "spot"}` after reading the Spot amount with `exchange_balances` (`spot`).

## A withdrawal that is unknown or pending

A withdrawal that `withdraw_confirm` journaled is never sent again, whatever its state. `pending` means the exchange
accepted it and reports it in progress, or reports it done while its arrival on chain is not confirmed yet (no
transaction hash yet, a transaction id that is not a 32-byte hash such as an internal transfer text, a transaction
not mined yet, or the chain could not be read; the answer's `note` says which). `unknown` means fundkit cannot tell
from the exchange's documented answers or the chain: a lost answer to the withdraw call, an HTTP 5XX, an
undocumented code or status, no history row or more than one, a row another open withdrawal may own, a reverted
transaction, or a hash that does not pay the hot wallet. `unknown` never means that nothing was withdrawn. The owner:

1. Calls `withdraw_status` with the `withdrawalId` again later: it reads the exchange by the withdrawal's own id
   (or, on Bybit and KuCoin without a match by `remark`, by address, chain, amount and time; on WhiteBIT by
   `unique_id` or `uniqueId`, with a second read of the newest 100 USDT withdrawals when the filtered read lists
   none) and, on the exchange's success, the transaction on chain. It sends nothing. A `pending` answer whose latest
   check read no status from the exchange says why in its `message` and in `lastCheck` (`lastCheckResult`
   `not_listed`: the exchange's history does not list the withdrawal yet; `read_failed`: the read failed, with the
   reason). If it stays `not_listed` long after the exchange's site shows the withdrawal, or the hot wallet received
   it, the history lookup does not find it: check the exchange's history and the hot wallet as in step 2.
2. If it stays `unknown`, checks the exchange's withdrawal history (the answer names where) for the amount, the
   network and the hot-wallet address, and the hot wallet on the network's explorer.
3. Never repeats the withdrawal with a new plan until the first one is settled: a second plan is a second
   withdrawal.

`fundkit inspect <withdrawalId>` prints the journaled record (read-only).

## A damaged withdrawal record

A damaged record in `$FUNDKIT_STATE_DIR/withdrawals/` (unreadable, a field of the wrong form, a plan that no longer
matches its hash, or a file not named `wd-<32 hex digits>.json`) is listed in the `journalWarning` of every
withdrawal result (`withdraw_prepare`, `withdraw_confirm`, `withdraw_status`), never in a top-up's or a transfer's.
fundkit never sends that withdrawal and never deletes or rewrites the file. It may have been sent, so the owner:

1. Runs `node bin/fundkit.mjs inspect <withdrawalId>` (or reads the entry in `journalWarning`): it shows the damage
   and the fields as written (unverified: exchange, state, amount, fee, hot wallet, network, times).
2. Checks the exchange's withdrawal history for that amount, network and address, and the hot wallet on chain.
3. Moves the file out of `withdrawals/` and keeps it, for example
   `mkdir -p "$FUNDKIT_STATE_DIR/set-aside" && mv "$FUNDKIT_STATE_DIR/withdrawals/<file>" "$FUNDKIT_STATE_DIR/set-aside/"`.

## Credentials asked for again

fundkit keeps the exchange API keys and the Doppler session in the memory of its MCP process only, never on
disk. They last only as long as the MCP process. When the MCP client stops the process, for example because T3
Code stops the process of a thread that has been idle for a while, the next fundkit call runs in a new process
that holds nothing: it answers `CREDENTIALS_NEEDED` and asks for the Doppler Service Token again (and, for keys
entered by hand, for those cards again). This is expected; nothing was lost on the exchange or in the journal.
The owner:

1. Chooses the Doppler Service Token (or manual entry) in the question the answer carries, and pastes the
   token into the private card, never in the chat.
2. Lets the agent repeat the call (`resume`); a journaled transfer or withdrawal is never sent again.

The same answer comes when the hot-wallet signer stopped and could not be started again: its message names the
exchanges whose Doppler keys were dropped and says to connect the Doppler Service Token again.


## A Hyperliquid top-up that stays pending

A Hyperliquid top-up is one Circle CCTP transaction; `topup_status` is `credited` only when its four proofs agree
([Reference](reference.md#hyperliquid-and-aster)) and names in `proofs` which one is still missing, with what Circle
reports (`circle.status`, `delayReason`, `forwardState`). A fast transfer usually completes within a minute. While
Circle reports `pending_confirmations` or `forwardState` `PENDING`, wait and call `topup_status` again. fundkit never
relays the CCTP message itself and never sends the deposit again. If it stays `unknown` (a proof disagrees, for example a
ledger entry already claimed by another plan), check the deposit in Circle's and Hyperliquid's own explorers with the
transaction hash and the Hyperliquid wallet's ledger before acting.

## An Aster top-up between its steps

An Aster top-up has two transfers: step 1 (hot wallet to the Aster wallet) and step 2 (the Aster wallet to the Aster
vault). Step 2 is sent once step 1's receipt shows the USDT in the Aster wallet: by `topup_confirm` within 90 seconds,
otherwise by the next `topup_status` (also after a restart). When `topup_status` answers `pending` with `step2.status`
`held`, step 2 was not sent; its `error` says why:

- `INSUFFICIENT_GAS`: the Aster wallet holds too little BNB (BSC) or ETH (Arbitrum One) for step 2's network fee. Send
  some to the Aster wallet, then call `topup_status` again.
- `EARLIER_TRANSFER_UNRESOLVED` or `WALLET_BUSY`: another transaction of the Aster wallet is not mined yet, or another
  call holds its lock. Call `topup_status` again once it is mined.
- `ASTER_WALLET_CHANGED`: the signer's Aster wallet is not the plan's (the Doppler config changed). Restore the plan's
  Aster wallet key in Doppler.

When `topup_status` answers `CREDENTIALS_NEEDED`, one of the two Aster keys is missing in Doppler or refused
(`missingSecrets` names it), and step 2 is not signed: restore it, then call `topup_status` again.

Until step 2 is sent, the USDT stays in the Aster wallet; do not move it by hand while the plan waits (fundkit would then
find no USDT for step 2). A step 2 that `topup_status` reports as `failed` reverted on chain: the USDT stays in the Aster
wallet and fundkit never sends step 2 again; move it to the Aster vault or back to the hot wallet yourself, after
checking the explorer link.

## An Aster withdrawal between its steps

An Aster withdrawal pays the Aster wallet first; `withdraw_status` then proves the arrival on chain and sends the
arrived amount from the Aster wallet to the hot wallet, once. A `pending` answer with a `note` saying that step 2 was not
sent names the reason (most often too little BNB or ETH in the Aster wallet): fix it and call `withdraw_status` again.
The withdrawal is `arrived` only when step 2's receipt shows the USDT reaching the hot wallet.

## Aster answers -1000 or -5050

**Code -1000, `No agent found`.** The API wallet that signed the request (`ASTER_API_WALLET_PRIVATE_KEY`) is not approved
for the account of the Aster wallet. `topup_prepare` then refuses the plan (`ASTER_API_WALLET_NOT_APPROVED`) and sends
nothing, and `exchange_balances` quotes Aster's answer. On the Aster site, logged in with the Aster wallet, approve the
API wallet with the withdrawal permission (or create a new one and put its key in Doppler), then repeat the call
([Secrets](secrets.md#hyperliquid-and-aster-wallets)).

**Code -5050, `This function can only be used after deposit`.** The account has had no deposit yet. This is not a fault:
`exchange_balances` reports the figure as `BALANCE_UNREADABLE`, and `topup_prepare` still plans the top-up. The balance is
readable once Aster has credited the first deposit.
