# fundkit

A lightweight toolkit for moving funds between crypto wallets and exchanges.

fundkit is an MCP server for Claude Code. It tops up **your own** exchange accounts with USDT from one
self-custody EVM hot wallet: you ask the assistant, fundkit reads the deposit address from your exchange
account, shows you one confirmation card, sends the on-chain transfer only after you approve it, and reports
when the exchange credits it.

- **Phase A (this release, slices 1 and 2):** hot wallet → Binance, Bybit, OKX, Gate, Bitget, KuCoin, MEXC and
  WhiteBIT, USDT on BNB Smart Chain and Arbitrum One (OKX: Arbitrum One only).
- **Phase B (planned):** exchange withdrawals (exchange → wallet → exchange).

## Support

Status per exchange and network. "supported": works in this release; "planned": a later slice or phase;
"no": the exchange has no USDT on that network.

| Exchange | Network | Deposit (Phase A) | Withdrawal (Phase B) |
| --- | --- | --- | --- |
| Binance | BSC (BEP20) | supported | planned |
| Binance | Arbitrum One | supported | planned |
| Bybit | BSC (BEP20) | supported | planned |
| Bybit | Arbitrum One | supported | planned |
| OKX | BSC (BEP20) | no | no |
| OKX | Arbitrum One | supported | planned |
| Gate | BSC (BEP20) | supported | planned |
| Gate | Arbitrum One | supported | planned |
| Bitget | BSC (BEP20) | supported | planned |
| Bitget | Arbitrum One | supported | planned |
| KuCoin | BSC (BEP20) | supported | planned |
| KuCoin | Arbitrum One | supported | planned |
| MEXC | BSC (BEP20) | supported | planned |
| MEXC | Arbitrum One | supported | planned |
| WhiteBIT | BSC (BEP20) | supported | planned |
| WhiteBIT | Arbitrum One | supported | planned |

Bitget and KuCoin: Classic accounts only (not the unified/UTA modes). No sub-accounts.

Only USDT. No TRON, TON or Solana; no gas management (the hot wallet must hold some BNB or ETH for the
network fee); no spending limits; nothing is ever sent without your approval on the card.

**Gas.** There is no gas pre-check. A failure before the broadcast attempt (for example, the fee estimate
fails) is reported in plain words, and nothing is sent (`GAS_ESTIMATE_FAILED`, `nothingSent: true`). A refusal
at or after the broadcast attempt (for example, the node answers that the wallet has too little BNB/ETH) is
reported as `status: "unknown"` with the transaction hash and the node's own words ("the node answered: …");
the plan is never re-signed or re-sent. Until that transaction's nonce is used on chain, later plans from the
same wallet on that chain hold `EARLIER_TRANSFER_UNRESOLVED`; see **Unblocking a held wallet** below.

## Networks

Without a named network, fundkit uses the first network in this order whose USDT deposit is enabled on the
destination account (a live read). You may name one (`bsc` or `arbitrum`).

| Order | Key | Chain id | USDT contract | Decimals | Default RPC (override) |
| --- | --- | --- | --- | --- | --- |
| 1 | `bsc` | 56 | `0x55d398326f99059fF775485246999027B3197955` | 18 | `https://bsc-dataseed.bnbchain.org` (`FUNDKIT_RPC_BSC`) |
| 2 | `arbitrum` | 42161 | `0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9` | 6 | `https://arb1.arbitrum.io/rpc` (`FUNDKIT_RPC_ARBITRUM`) |

Exchange network ids (BSC / Arbitrum One): Binance `BSC` / `ARBITRUM`, Bybit `BSC` / `ARBI` (ccxt 4.5.95); OKX
none / `USDT-Arbitrum One` (OKX lists no USDT on BSC, so the default choice is Arbitrum One); Gate `BSC` /
`ARBEVM`; Bitget `BEP20` / `ArbitrumOne`; KuCoin `bsc` / `arbitrum`; MEXC `netWork` `BSC` / `ARB` (the address row
is matched by the network name of that currency-config row); WhiteBIT `BEP20` / `ARBITRUM`. Before every send
fundkit reads the token's `decimals()` on-chain and holds if it differs from this table.

## Install

Requirements: Node.js 22 or later, on the machine whose IP address your exchange API keys are bound to.

```sh
git clone https://github.com/pogorelov17/fundkit.git
cd fundkit
npm ci
claude mcp add fundkit -- node "$PWD/bin/fundkit.mjs" mcp
```

In Claude Code, `/mcp` then lists the `fundkit` server with six tools: `topup_prepare`, `topup_confirm`,
`topup_status`, `fundkit_credentials`, `fundkit_secret_submit`, `fundkit_secret_cancel`.

## Secrets (Doppler)

One Doppler config holds:

| Name | What | Read by |
| --- | --- | --- |
| `BINANCE_APIKEY`, `BINANCE_SECRET` | Binance API key with reading enabled (deposit address, deposit history) | the intake process, which hands accepted values to the MCP process |
| `BYBIT_APIKEY`, `BYBIT_SECRET` | Bybit **main-account** API key (Bybit gives deposit addresses only to main-account keys) | the intake process, which hands accepted values to the MCP process |
| `OKX_APIKEY`, `OKX_SECRET`, `OKX_PASSWORD` | OKX API key with the **Read** permission, and its API passphrase | the intake process, which hands accepted values to the MCP process |
| `GATE_APIKEY`, `GATE_SECRET` | Gate API v4 key with **Wallet** read permission (its secret is 64 hex characters) | the intake process, which hands accepted values to the MCP process |
| `BITGET_APIKEY`, `BITGET_SECRET`, `BITGET_PASSWORD` | Bitget (Classic account) API key with read-only permission, and its API passphrase | the intake process, which hands accepted values to the MCP process |
| `KUCOIN_APIKEY`, `KUCOIN_SECRET`, `KUCOIN_PASSWORD` | KuCoin (Classic account) API key with the **General** permission, and its API passphrase | the intake process, which hands accepted values to the MCP process |
| `MEXC_APIKEY`, `MEXC_SECRET` | MEXC API key with **SPOT_WITHDRAW_READ** (MEXC requires this read permission for the deposit address and deposit history reads; it does not allow withdrawals) | the intake process, which hands accepted values to the MCP process |
| `WHITEBIT_APIKEY`, `WHITEBIT_SECRET` | WhiteBIT API key with `/api/v4/main-account/address` and `/api/v4/main-account/history` enabled | the intake process, which hands accepted values to the MCP process |
| `WALLET_PRIVATE_KEY` | the hot wallet's EVM private key (64 hex characters, with or without `0x`) | only the signer process |
| `WALLET_EVM_ADDRESS` | optional: the hot wallet's `0x` address. When the config holds the name (even with an empty or whitespace-only value, or one that is not a string), the signer checks it against the address derived from `WALLET_PRIVATE_KEY` (letter case ignored) and signs nothing while they differ (`WALLET_ADDRESS_MISMATCH`) | only the signer process |

The exchange keys need read access only and are IP-bound to the server. The API passphrase of OKX, Bitget and
KuCoin (`<EXCHANGE>_PASSWORD`, ccxt's `password`) is handled exactly like the key and the secret: from the same
Doppler config, or one more private card in a manual entry; kept in memory for the session only, checked by the
same wallet-secret refusal, redacted from every log line and error, and never part of a result or message. When
the exchange refuses a key (on the six slice-2 exchanges: a ccxt authentication error), `topup_prepare` holds
`KEY_CANNOT_READ` naming every cause that answer can have: a wrong API key, secret or passphrase, this server's IP
missing from the key's IP whitelist, or the exchange's permission (in plain words) missing. fundkit asks for a read-only
**Doppler Service Token** (`dp.st.…`) through a private card (T3 Code `request_secret` with file delivery): the
value never reaches the chat, an MCP message, argv, the environment or a log. A short-lived **intake** process,
started for each delivered file, reads it once, checks it and deletes it only when it holds the card's kind of
value; the MCP process never opens a card's file. The exchange keys are downloaded from Doppler by an intake
process too (given the token over stdin, on connect and on every later read): it requests only the exchange
names, and of those only the names of an exchange a request needs, whichever exchanges were named when Doppler
was connected (so a session connected for Binance reads `BYBIT_APIKEY`, `BYBIT_SECRET` for a Bybit plan; the
Doppler option and the token card name every exchange secret above). It checks each value with the same checks as an exchange-key card (below) and answers the MCP process with
the accepted values or a refusal (`DOPPLER_VALUE_REFUSED`, naming the secret and why, never its value), so a
wallet key stored in Doppler under an exchange name never reaches the MCP process. On connect the signer (below) is started before the
exchange keys are read, so that the intake has the hot wallet's address. The MCP process starts a separate **signer** process,
hands it the token over stdin, and the signer alone requests `WALLET_PRIVATE_KEY` (with `WALLET_EVM_ADDRESS`). The MCP process never
holds the key; tools only show the wallet address. When the MCP client goes away (stdin reaches end-of-file),
fundkit stops the signer, forgets the credentials and exits.

Instead of Doppler, the exchange keys can be entered manually, one private card per value (API key, API secret,
and the API passphrase for OKX, Bitget and KuCoin). Sending still needs
the Doppler Service Token, because the signer reads the hot-wallet key from Doppler.

Only the signer process ever fetches `WALLET_PRIVATE_KEY`; nobody is ever asked to paste it. If a wallet
private key or seed phrase is pasted into a private card anyway (an exchange-key card or the Doppler Service
Token card), only the intake process reads it: it checks the raw bytes before turning them into text and
refuses any value that **contains** wallet-key material anywhere, whatever wraps it (quotes, `0x`,
`WALLET_PRIVATE_KEY=…`, JSON, a trailing comma, spaces, newlines, other text around it): a run of 60 or more
contiguous hex digits (a private key, any letter case, also with a few of its 64 digits missing), 12 or more
consecutive words of letters separated by anything but letters and digits (a seed phrase of 12, 15, 18, 21 or
24 words, any letter case), an extended private key (`xprv…`) or a PEM private key block. One value is judged
otherwise: a value that is **exactly 64 hex characters** and nothing else (any letter case; no `0x`, spaces,
quotes or other characters), the shape of a Gate API secret, is read as a secp256k1 private key and refused
only when its address equals the hot wallet's (compared case-insensitively). The hot wallet's address is the one
the signer reports for the key it loaded; the intake gets that address, never the key. A value that is not a
valid private key (0, or the curve order or above) is accepted. When the address is not known (no Doppler
Service Token connected, or the signer did not start, for example `KEY_MALFORMED`), such a value is refused
like any other hex run: connect the Doppler Service Token before entering a 64-hex secret manually. (With
`WALLET_EVM_ADDRESS` set to another address the signer still starts and reports the address of the key it
loaded, signing nothing; that key is what such a value is compared with.) Only these forms are
detected: a wallet key in any other encoding (for example base64, or hex split into groups by spaces or
dashes) is not recognised, so never paste one. Binance's documented HMAC key
and secret are 64 letters and digits of mixed case, not hex
([example](https://github.com/binance/binance-spot-api-docs/blob/master/rest-api.md#signed-endpoint-examples-for-post-apiv3order));
Bybit's docs give no format (their placeholder is 18 characters), and its keys are one word of letters and
digits. A key or secret on a card is one word of 8 to 512 visible ASCII characters, a passphrase one of 4 to 512. A Binance Ed25519/RSA or Bybit RSA private key (PEM) cannot be entered on a card. The intake refuses
the value, overwrites its buffer with zeros and answers the MCP process with a refusal code and a fixed reason,
never with any of the bytes. The value never reaches the MCP process, a result, a log line or an error. A file
whose content is not the card's kind of value (a wallet secret, a non-token on the token card, anything that is
not an API key or secret on a manual card, an empty file) is **left in place**, unchanged, and the reply says
so: fundkit never deletes a file it was pointed to by mistake. If such a file was delivered for the card, delete
it without opening it.

## Tools

| Tool | Arguments | Result |
| --- | --- | --- |
| `topup_prepare` | `exchange` (`binance`, `bybit`, `okx`, `gate`, `bitget`, `kucoin`, `mexc` or `whitebit`), `amount` (exact decimal string, e.g. `"2"`), `network?` (`bsc`/`arbitrum`) | a plan: plan id, hot-wallet address, exchange, network and chain id, token contract, deposit address with its source and UTC read time, amount, hot-wallet USDT balance on the plan's network only (`hotWalletBalance`, with `hotWalletBalanceNetwork` naming the network key; the card shows `Hot-wallet USDT balance on BNB Smart Chain (BEP20): 5 USDT`), deposit minimum (or `Destination deposit minimum unknown.`), the Binance `depositDust` threshold when published, `tokenContractNote` (`Token contract not confirmed by <Exchange>.`, also on the card) when the exchange publishes no USDT contract for the network, expiry (15 minutes), plan hash; or a hold with its code and reason |
| `topup_confirm` | `planId` | opens exactly one confirmation card with every plan field; the card waits for the owner until the plan expires. Only on approval: checks the expiry, re-reads the deposit address (it must be identical), checks decimals and balance, signs, journals the signed transaction, broadcasts it once. Returns `status: "sent"`, the transaction hash and an explorer link. A repeated confirm returns the first hash and sends nothing |
| `topup_status` | `planId` | the on-chain receipt (read by hash for every journaled transaction) and the exchange's deposit record matched by transaction hash: `pending`, `credited` (with `amount`, or `amount: null` and `amountUnavailable` when the exchange's amount is missing or not a decimal string), `held` (with the exchange's own status text; also when the exchange rejected or rolled back the deposit), `failed` (only when the receipt's status is explicitly reverted and the exchange lists no deposit with the hash), or `unknown` (no receipt, or a receipt without a recognisable status, on this RPC node and no deposit record at the exchange; a reverted receipt that the exchange contradicts or that could not be checked against the exchange; the answer points to the explorer link) |
| `fundkit_credentials` | `provider` (`doppler`/`manual`), `exchanges`, `resume?` | the next private card to open |
| `fundkit_secret_submit` | `stepId`, `file` | the next card, or `ready` (with `resume`) |
| `fundkit_secret_cancel` | `stepId` | `cancelled`; a manual entry in progress keeps nothing |

When an exchange has no credentials, `topup_prepare`, `topup_confirm` and `topup_status` answer
`CREDENTIALS_NEEDED` with a `choiceStep` (Doppler Service Token first and default, manual entry second) and a
`resume` call. For a plan with a journaled transaction, `topup_status` first reads the chain: its
`CREDENTIALS_NEEDED` answer also carries the hash, the explorer link and what the chain shows (`onChain`), names
the exchange credit as the part awaiting verification (`awaiting`), and never says that nothing was sent; its
`resume` finishes the same plan's status once the credentials are connected.

**Exactly once.** The signed transaction and its hash are written to the journal before the broadcast: the
whole record is written (a short write is continued; a write that makes no progress, or fails, fails the save),
fsynced, renamed into place, read back byte for byte and inspected again; only a record that reads back as this
exact intact signed record is broadcast, and a failed save or check means no broadcast at all (with
`broadcastAttempted: false`; "nothing sent" only while the plan's record is still its intact `prepared` one).
Before signing, the nonce chosen for the plan is journaled as a field of its own (`nonceReservation`: plan id,
plan hash, chain id, nonce); the signed transaction must carry exactly that nonce, before the broadcast and on
every later inspection of the record. Once that reservation is durable, and in this order immediately before the
signer is called, the plan's own record is read again (damaged now, the plan is possibly sent and is not signed,
`PLAN_CORRUPT`) and the plan's expiry is checked (`PLAN_EXPIRED`). A confirm that ends without journaling a signed
transaction (the signer refused, for example `WALLET_ADDRESS_MISMATCH`, or a check held) clears its reservation
before it answers, and a refused plan keeps none; a reservation left by a confirm that stopped before signing is
cleared by the next confirm on that wallet and chain, under the wallet+chain lock, before its nonce is chosen
(`WALLET_BUSY` while a confirmation of that plan is running). No two intact records hold the same reservation. After the broadcast, its outcome is journaled only over the exact signed
record this confirm wrote: a record that changed or was damaged meanwhile is left as it is (so that plan is
possibly sent, see **A damaged journal record**) and the answer still carries the outcome and the hash, with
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
read, or its search did not complete (`HISTORY_INCOMPLETE`, see **Deposit lookup**), it is `unknown` too.
Nothing else is ever `failed`; a receipt whose status is missing or not recognised proves nothing. Otherwise, if the exchange lists the
hash, its record decides (`pending`/`credited`/`held`), whether or not the RPC node shows a receipt
(some load-balanced or pruned nodes lack receipts of mined transactions). An exchange that rejected or rolled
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

**The card** stays open until the plan expires (not the MCP SDK's 60-second default). A card that gets no
answer by then, or that the client fails to show, is `CARD_NO_ANSWER`: nothing sent, and the plan stays
confirmable until it expires. So is a card whose `topup_confirm` call the client cancels or times out before the
owner answers: an approval given after that signs nothing (the assistant would never see the result); call
`topup_confirm` again. Only an explicit decline or dismissal ends the plan.

**One confirm at a time.** A confirm holds the plan's lock file, exclusive between processes on the host: it
appears atomically with its owner (pid, a random nonce and, on Linux, the process start time, written to a
temporary file and hard-linked into place), and a lock left by a dead process (or by a process whose pid was
since reused: another start time) is reclaimed only by the one process that creates the reclaim marker for that
owner, while the lock still names that owner (see **A wallet lock that will not clear**). After the card is approved, the confirm reads the
plan's journal record again and signs only if it is still `prepared`; a record that is already signed, sent,
unknown or refused is answered as it stands. A repeat confirm of a plan whose intact record already holds a
journaled transaction answers that transaction (its hash, `already: true`) without taking the plan lock, so it is
never `CONFIRM_IN_PROGRESS`. A repeat confirm that arrives while the first confirm still runs and before its
transaction is journaled may answer `CONFIRM_IN_PROGRESS` without a hash; it never sends a second transaction.
Once the transaction is journaled, every repeat returns the original hash.

**One transaction per nonce.** The hot wallet's nonces on each chain belong to one confirm at a time, in every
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
the owner resolves it as described in **A damaged journal record**. fundkit assumes no other process modifies the
state directory while it runs; protection against deliberate tampering is out of scope. If a damaged record's
transaction was not mined, a later plan's transaction from the same wallet and chain may take its nonce; then only
one of the two mines, and each plan's status says what the chain and the exchange show for its own hash (never
`credited` without the exchange's credit, never "nothing sent" for a journaled transaction).

**Unblocking a held wallet.** fundkit never re-sends, re-signs or replaces a journaled transaction, so a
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
     from the file; follow **A damaged journal record** instead. `inspect` never creates
     the state directory or anything in it.
   - **Cancel it.** In the owner's wallet app, send any transaction from the hot wallet with that nonce (for
     example 0 BNB/ETH to the wallet itself, with the nonce set by hand). Once that transaction is mined (check
     it on the explorer), the approved transfer can never be mined; until then either may be.
     `topup_status` of the old plan then stays `unknown` (the nonce has moved on).
4. Calls `topup_confirm` for the held plan again before it expires, or prepares a new plan.

**A wallet lock that will not clear.** A confirm holds the wallet+chain lock file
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

**A damaged journal record.** A damaged record in `$FUNDKIT_STATE_DIR/plans/` blocks only its own plan: fundkit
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

**Exchange deposit status mapping.** Binance (`sapi/v1/capital/deposit/hisrec`, [docs](https://developers.binance.com/docs/wallet/capital/deposite-history)):
`0` pending, `1` and `6` credited, `2` (rejected) held as rejected by the exchange, `7` (Wrong Deposit) and `8` (Waiting User confirm) held; any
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

**Slice 2 exchanges** (status field; sources quoted in `src/venues/<exchange>.mjs`). OKX (`state`,
[docs](https://www.okx.com/docs-v5/en/)): `1`, `2` credited; `0` pending; `8`, `11`, `12`, `13`, `14`, `17` held.
Gate (`status`, [docs](https://www.gate.com/docs/developers/apiv4/en/)): `DONE`, `DEP_CREDITED` credited; `PEND`,
`TRACK` pending; `REVIEW`, `BLOCKED`, `MANUAL` and any record with `refund_status` held; `INVALID` rejected. Bitget
Classic (`status`): `success` credited, `pending` pending, `fail` rejected. KuCoin Classic (`status`, including the
statuses of KuCoin's 2026-06-03 API upgrade): `SUCCESS`, `PRE_SUCCESS` credited; `PROCESSING`, `WALLET_PROCESSING`
pending; `WAIT_TRM_MGT`, `TRM_MGT_REJECTED`, `WAIT_RISK_MGT`, `RISK_MGT_REJECTED`, `ROLLBACKING` held; `FAILURE`,
`ROLLBACK` rejected. MEXC (`status`, [docs](https://mexcdevelop.github.io/apidocs/spot_v3_en/)): `5`, `9`, `12`
credited; `2`, `3`, `4` pending; `1`, `6`, `8`, `11` held; `7`, `10` rejected. WhiteBIT (`status`,
[docs](https://docs.whitebit.com/api-reference/account-wallet/get-deposit-withdraw-history.md)): `3`, `7`, `29`
(credited, on hold until the network fully confirms) credited; `15`, `23` pending; `5` (unconfirmed by user), `21`,
`22`, `26`, `27`, `28` held; `4`, `9` rejected. "Rejected" is `held` with `exchangeRejected: true`, as above. For
these exchanges an undocumented status is `unknown` with the raw value. Deposit minimum: OKX `minDep`, Bitget
`minDepositAmount`, KuCoin `depositMinSize`; WhiteBIT `limits.deposit[network].min` and the address answer's
`required.minAmount`, the higher of the two when both are published; Gate the address answer's
`min_deposit_amount`, only when that answer is unambiguous for the chain (exactly one `multichain_addresses` row,
for the chosen chain, whose address is the top-level `address`, compared as a checked EVM address, so lowercase and
EIP-55 spellings match). `topup_prepare` applies a minimum from the
address read too. Otherwise, and on MEXC, `Destination deposit minimum unknown.` Token contract: checked against OKX `ctAddr`, Gate `contract_address`,
Bitget and KuCoin `contractAddress`, MEXC `contract`; WhiteBIT publishes none, and an empty contract confirms
nothing: the plan and card then say `Token contract not confirmed by <Exchange>.` Deposit address: Gate's and
WhiteBIT's reads create the owner's address on first use; on the others, an account without one holds
`DEPOSIT_ADDRESS_MISSING` (open the exchange's deposit page for USDT on that network once). fundkit never calls an
address-create endpoint. OKX uses the row marked `selected`; KuCoin the v3 endpoint; Bitget its own chain id
`BEP20`; MEXC the row whose `network` is the currency-config row's. A MEXC deposit record's `coin` is `USDT`, or
`USDT-<network>` with the plan's `netWork` id or config-row network name, in any case (ticker included); anything else is
`BAD_RESPONSE`.

**Exchange field types.** Every exchange field fundkit decides on must have its documented JSON type on the
wire, as recorded from the raw response (`src/venues/wire.mjs`), not as ccxt hands it over: ccxt re-quotes every
number of a response that holds an integer above 2^53, so the JSON number `1` would otherwise pass as the string
`"1"`. Strings: Bybit `chainDeposit`, `depositMin`, `contractAddress`, `depositType`; Binance `depositMin`,
`depositDust`, `contractAddress`; credited amounts. Integers: Bybit `retCode`, `status`, `travelRuleStatus`;
Binance `status`, `travelRuleStatus`, `isDefault`; an integer is read as a JSON number written on the wire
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

**Deposit lookup (slice 2).** The same three outcomes, with each exchange's limits: OKX the `txId` query, then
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

**Deposit lookup.** `topup_status` searches the exchange's deposit history from 10 minutes before the plan was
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

### Hold and refusal codes

Every hold gives a plain reason. A hold before anything was signed, or after a signature was discarded unjournaled,
says that nothing was sent (`nothingSent: true`). `nothingSent: true` means that this call sent nothing; it says
nothing about another plan's transaction. One hold does not: when the signed transaction could not be
journaled intact (`JOURNAL_WRITE_FAILED` or `JOURNAL_VERIFY_FAILED` once the record no longer reads back as the
plan's intact `prepared` record), the answer carries its `txHash` and `broadcastAttempted: false`, and no
`nothingSent`: fundkit never broadcast it and never signs that plan again. `topup_status` for a journaled
transaction (including its `CREDENTIALS_NEEDED` and its `unavailable` read errors) and `PLAN_CORRUPT` carry the
transaction hash (for `PLAN_CORRUPT`: as journaled, unverified, when it is readable) and never say that nothing was
sent.

| Code | Meaning |
| --- | --- |
| `UNKNOWN_EXCHANGE` | the exchange is not one of `binance`, `bybit`, `okx`, `gate`, `bitget`, `kucoin`, `mexc`, `whitebit` |
| `AMOUNT_INVALID`, `AMOUNT_NOT_POSITIVE` | the amount is not a plain positive decimal such as `2` or `10.5` |
| `AMOUNT_TOO_PRECISE` | a non-zero digit beyond the decimal places the token has (18 on BSC, 6 on Arbitrum); trailing zeros are accepted |
| `NETWORK_UNSUPPORTED` | the named network is not `bsc` or `arbitrum` |
| `DEPOSIT_DISABLED` | the named network's USDT deposit is disabled or busy on the account |
| `DEPOSIT_FLAG_UNREADABLE` | the exchange's deposit flag for a network is unreadable (Binance `depositEnable` or `busy` not the JSON boolean `true`/`false`; Bybit `chainDeposit` not the JSON string `"0"`/`"1"`, a JSON number included); it names the network and the field. Only the documented disabled value skips a network in the default choice |
| `NO_NETWORK_ENABLED` | without a named network: no supported network is usable on the account (each is named with why: not listed, disabled or busy). A network the account does not list is skipped like a disabled one; a read failure or malformed data still holds |
| `NETWORK_NOT_LISTED`, `AMBIGUOUS_ROWS`, `BAD_RESPONSE`, `WRONG_CHAIN`, `WRONG_COIN` | the exchange's answer is missing, ambiguous, malformed (a list that is not a list of records, a field of another JSON type than documented; see **Exchange field types**) or for something else (Binance's deposit address list row must name the address space `ETH`, which Binance documents for every EVM network) |
| `CONTRACT_MISMATCH` | the exchange's USDT contract for the network is not the table's |
| `MEMO_REQUIRED`, `MEMO_FLAG_UNREADABLE` | the exchange requires a memo/tag on that network (Binance: the network row's `withdrawTag` is `true`, or the address row has a `tag`; Bybit: `tagDeposit` is set; Gate: the chain's `is_tag` is 1, or the address row has a `payment_id`), or Binance's `withdrawTag` is not `true`/`false` |
| `READS_DISAGREE` | the two deposit address reads disagree |
| `DEPOSIT_ADDRESS_MISSING` | the account has no USDT deposit address on that network yet (OKX, Bitget, KuCoin, MEXC; also an address Gate failed to obtain): open the exchange's deposit page for USDT on that network once, then prepare again. fundkit never creates one through the API |
| `ADDRESS_INVALID`, `ADDRESS_CHECKSUM`, `ADDRESS_ZERO`, `ADDRESS_IS_CONTRACT`, `ADDRESS_IS_HOT_WALLET` | the deposit address is not a usable EVM recipient |
| `DEPOSIT_MINIMUM_UNREADABLE` | the exchange publishes a minimum that is not a decimal string (a JSON number, which may have lost digits when the response was parsed, an exponent form, anything else); fundkit never converts it. The JSON type is the one in the raw HTTP response: fundkit records it while ccxt parses the response, because ccxt turns every number of a response holding an integer above 2^53 into a string |
| `BELOW_DEPOSIT_MINIMUM` | the amount is below the exchange's published deposit minimum (compared exactly, at any number of decimal places) |
| `BELOW_DEPOSIT_DUST`, `DEPOSIT_DUST_UNREADABLE` | Binance publishes no `depositMin` but a `depositDust` on the network row: the amount is at or below it, or it is not a decimal string (a JSON number included). `depositDust` has no documented meaning, so it is never shown as the minimum; the plan and the card show it as the dust threshold |
| `KEY_CANNOT_READ`, `KEY_NOT_MAIN_ACCOUNT`, `EXCHANGE_ERROR` | the exchange key cannot do the reads (the message names the permission it needs; on the slice-2 exchanges also a wrong key, secret or passphrase and the IP whitelist), or the exchange call failed |
| `CREDENTIALS_NEEDED` | the exchange has no API credentials in this session (with `choiceStep`) |
| `HOT_WALLET_LOCKED` | no Doppler session, or the signer is not running |
| `RPC_UNAVAILABLE`, `RPC_WRONG_CHAIN` | the chain could not be read, or the RPC serves another chain |
| `DECIMALS_MISMATCH` | the token's on-chain decimals differ from the table |
| `INSUFFICIENT_BALANCE` | the amount is above the hot wallet's on-chain USDT balance |
| `PLAN_UNKNOWN`, `PLAN_CORRUPT`, `PLAN_EXPIRED`, `PLAN_NOT_SENT` | no such plan; a journal record that is not intact (`status: "unknown"`, `possiblySent: true`, the hash as journaled, `verified` and `damagedFields`; see **A damaged journal record**); an expired plan (also checked immediately before signing, after every read, wait and estimate); a status query for an intact plan never signed (with its `state`) |
| `CARD_DECLINED` | the owner declined or dismissed the card (final for the plan) |
| `CARD_NO_ANSWER` | the card got no answer before the plan expired, the client could not show it (transport error), or the client cancelled or timed out the `topup_confirm` call before the answer; not a decline: the plan stays confirmable until it expires |
| `ELICITATION_UNSUPPORTED` | the MCP client cannot show the card |
| `ADDRESS_CHANGED` | the deposit address re-read after approval differs from the plan (final) |
| `HOT_WALLET_CHANGED` | the signer's address is not the plan's hot wallet (final) |
| `CONFIRM_IN_PROGRESS` | another confirm of the same plan is running and has not journaled a transaction yet (no hash); this call sent nothing. Once the transaction is journaled, a repeat confirm returns its hash |
| `WALLET_BUSY` | the hot wallet's lock on that chain stayed held for 30 s (normally by another confirm; the message names the lock file and its pid; `unblock` points to **A wallet lock that will not clear**), or another plan on that wallet and chain still holds an unused nonce reservation while a confirmation of that plan is running (the message names it); nothing signed, the plan stays confirmable |
| `EARLIER_TRANSFER_UNRESOLVED` | another plan's intact journaled transaction from the same wallet on the same chain has a nonce the chain has not used yet (`blockingPlan`: its plan id, hash, nonce, state, explorer link); nothing signed, the plan stays confirmable; `unblock` points to **Unblocking a held wallet** |
| `DUPLICATE_TRANSACTION` | the signed transaction is already journaled for another plan, or is the one a damaged record names (its hash as journaled or of its signed bytes); this confirm sent nothing (`nothingSent: true`): the signature is discarded, never journaled or sent. The identical transaction may already have been sent under the damaged record (or under the other plan) |
| `GAS_ESTIMATE_FAILED` | not sent: the fee estimate failed before the broadcast attempt (e.g. too little BNB/ETH for the network fee), said in plain words. A refusal at or after the broadcast attempt is not a hold: it is `status: "unknown"` with the hash and the node's own words (see **Gas**) |
| `PLAN_CHANGED` | when the signed transaction was about to be journaled, the plan's record no longer held the nonce this confirm reserved: the signature was discarded (never journaled or broadcast), nothing sent; call `topup_confirm` again before the plan expires |
| `JOURNAL_WRITE_FAILED`, `JOURNAL_VERIFY_FAILED` | a journal record could not be written durably (write, fsync or rename failed), or did not read back exactly as written. Before signing, or when the record still reads back as the plan's intact `prepared` record: nothing sent (`nothingSent: true`). After signing otherwise: the signed transaction was never broadcast (`broadcastAttempted: false`, its `txHash`, no `nothingSent`), the plan is never signed again, and a damaged record blocks that plan (`unblock`) |
| `BROADCAST_UNKNOWN`, `BROADCAST_UNACKNOWLEDGED` | not holds: the journaled `failure.code` of a broadcast whose outcome is unknown (the node answered an error or the connection failed; the node answered something other than the transaction's own hash). The answer is `status: "unknown"` with the hash, never "nothing sent" |
| `READ_FAILED`, `RPC_RECEIPT_MISMATCH`, `RPC_TRANSACTION_MISMATCH`, `HISTORY_INCOMPLETE` | under `unavailable` in `topup_status`: a read failed without a code of its own; this node's receipt or transaction for the hash carries another or a malformed hash (its evidence is not used); the exchange deposit history search did not complete (see **Deposit lookup**) |
| `SIGNED_TX_MISMATCH`, `UNEXPECTED_ERROR` | an internal check failed; nothing sent (after the signed transaction was journaled, `UNEXPECTED_ERROR` is its journaled `failure.code` and the answer is `status: "unknown"` with the hash) |
| `SIGNER_EXITED`, `SIGNER_TIMEOUT`, `SIGNER_FAILED`, `SIGN_FAILED`, `CHAIN_NOT_CONFIGURED`, `TOKEN_NOT_CONFIGURED` | the signer process exited, did not answer in time, or refused (a chain id or token it is not configured for, a signing failure); nothing signed is kept, nothing sent |
| `WALLET_ADDRESS_MISMATCH` | `WALLET_EVM_ADDRESS` in the Doppler config is not the address of `WALLET_PRIVATE_KEY` (the message names both addresses, or says the value is not an address without repeating it); the signer signed nothing, nothing sent, the plan stays confirmable. Correct the Doppler config, then restart fundkit: the signer reads Doppler only when it starts |
| `BAD_REQUEST`, `BAD_WALLET` | a malformed request (to the signer, the intake process or `fundkit_credentials`), or a wallet lock asked for without a chain id and address (a fundkit bug); nothing sent |
| `TOKEN_FORMAT`, `TOKEN_REJECTED`, `TOKEN_DROPPED`, `MISSING_SECRETS`, `KEY_MALFORMED`, `DOPPLER_UNAVAILABLE`, `DOPPLER_TIMEOUT`, `DOPPLER_RATE_LIMITED`, `DOPPLER_BAD_RESPONSE`, `DOPPLER_UNEXPECTED_SECRETS`, `DOPPLER_API_REFUSED`, `DOPPLER_VALUE_REFUSED`, `DOPPLER_ERROR` | the Doppler Service Token or a Doppler secret could not be used: the token is malformed, rejected or no longer held; a secret is missing, malformed, unexpected or refused (a wallet secret where an exchange key belongs, named, never its value); Doppler is unreachable, slow, rate-limited or answered something unusable; `FUNDKIT_DOPPLER_API` is not a loopback test server; or another Doppler failure |
| `VALUE_REFUSED`, `FILE_PATH`, `FILE_MISSING`, `FILE_STALE`, `FILE_UNSAFE`, `FILE_EMPTY`, `FILE_NOT_CONSUMED`, `STEP_UNKNOWN`, `STEP_USED`, `STEP_CANCELLED`, `STEP_EXPIRED`, `INTAKE_FAILED` | a private card's value or file was refused (a refused value's file is left in place: a path that is not the host's absolute path, a missing, older-than-the-step, unsafe or empty file, a file that changed or disappeared before fundkit could remove it), the card is unknown, already used, cancelled or expired, or the intake process failed |

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `FUNDKIT_STATE_DIR` | `${XDG_STATE_HOME:-$HOME/.local/state}/fundkit/v2` | the plan journal |
| `FUNDKIT_RPC_BSC` | `https://bsc-dataseed.bnbchain.org` | BNB Smart Chain RPC |
| `FUNDKIT_RPC_ARBITRUM` | `https://arb1.arbitrum.io/rpc` | Arbitrum One RPC |
| `FUNDKIT_DOPPLER_API` | `https://api.doppler.com` | tests only: a loopback fake Doppler (any other value is refused) |

## Development

```sh
npm ci
npm test          # node --test, all tests; the integration tests need anvil
npx eslint .
npx prettier --check .
```

The integration tests run against a local [anvil](https://getfoundry.sh/) chain from **Foundry 1.10.1**
(`anvil` on `PATH`, or `ANVIL_BIN`); without it they fail with the install hint:

```sh
curl -L https://foundry.paradigm.xyz | bash
~/.foundry/bin/foundryup --install 1.10.1
export PATH="$HOME/.foundry/bin:$PATH"
```

The mock USDT (`tests/fixtures/MockUSDT.sol`) and its compiled artifact (`tests/fixtures/MockUSDT.json`, solc
0.8.30 via forge 1.10.1) are committed; tests do not compile. They copy its runtime code onto the real USDT
address of the local chain, so the network table is used unchanged. No test contacts a real exchange, Doppler
or a public RPC.

The slice-2 venue tests (`tests/venue-<exchange>.test.mjs`) run the real pinned ccxt client with its HTTP
transport answered locally (`tests/wired.mjs`), from the documented response shapes.

Pinned dependencies: `ccxt` 4.5.95, `@modelcontextprotocol/sdk` 1.32.2, `zod` 3.25.76, `viem` 2.58.8.
An npm `overrides` entry pins `ws` (used by ccxt and viem, which lock 8.21.0) to 8.23.1 for advisory
GHSA-37g9-w4hg-h9qr.
