# Secrets (Doppler)

Which secrets fundkit reads, which process reads each, and how a private card keeps a value out of the chat. The
short version is in the [README](../README.md#secrets).

One Doppler config holds:

| Name | What | Read by |
| --- | --- | --- |
| `BINANCE_APIKEY`, `BINANCE_SECRET` | Binance API key with reading enabled (deposit address, deposit history), **Permits Universal Transfer** and, for withdrawals, **Enable Withdrawals** | the intake process, which hands accepted values to the MCP process |
| `BYBIT_APIKEY`, `BYBIT_SECRET` | Bybit **main-account** API key (Bybit gives deposit addresses only to main-account keys) with **Unified Trading** (to read the unified account), **AccountTransfer** and, for withdrawals, Wallet **Withdraw** | the intake process, which hands accepted values to the MCP process |
| `OKX_APIKEY`, `OKX_SECRET`, `OKX_PASSWORD` | OKX API key with the **Read** and **Trade** permissions and, for withdrawals, **Withdraw**, and its API passphrase | the intake process, which hands accepted values to the MCP process |
| `GATE_APIKEY`, `GATE_SECRET` | Gate API v4 key with **Wallet** read-write, **Spot** and **Futures** permissions, the **unified** permission ("Margin Trading (Unified Account)" in the key editor) and, for withdrawals, **Withdrawal** read-write (its secret is 64 hex characters) | the intake process, which hands accepted values to the MCP process |
| `BITGET_APIKEY`, `BITGET_SECRET`, `BITGET_PASSWORD` | Bitget API key with the wallet read permission, **spot order read**, **futures position read** and **Transfer** (Classic account), or **UTA mgt.** read & write (unified account), and, for withdrawals, **Withdraw** (Classic) or **UTA withdrawal** (unified account), and its API passphrase | the intake process, which hands accepted values to the MCP process |
| `KUCOIN_APIKEY`, `KUCOIN_SECRET`, `KUCOIN_PASSWORD` | KuCoin API key with the **General**, **Unified Account**, **Futures Trading** and **Universal/Flex Transfer** permissions and, for withdrawals, **Withdrawal**, and its API passphrase | the intake process, which hands accepted values to the MCP process |
| `MEXC_APIKEY`, `MEXC_SECRET` | MEXC API key with **SPOT_WITHDRAW_READ** (MEXC requires this read permission for the deposit address and deposit history reads, and for the withdrawal configuration and history), **SPOT_TRANSFER_WRITE**/**SPOT_TRANSFER_READ** and, for withdrawals, **SPOT_WITHDRAW_WRITE** | the intake process, which hands accepted values to the MCP process |
| `WHITEBIT_APIKEY`, `WHITEBIT_SECRET` | WhiteBIT API key with `/api/v4/main-account/address` and `/api/v4/main-account/history` enabled, **Balance transfer** and, for withdrawals, `/api/v4/main-account/withdraw-pay` | the intake process, which hands accepted values to the MCP process |
| `HOT_WALLET_PRIVATE_KEY` | the hot wallet's EVM private key (64 hex characters, with or without `0x`); fundkit reads it under this name only, and a config without it answers `MISSING_SECRETS` naming it | only the signer process |
| `HOT_WALLET_EVM_ADDRESS` | optional: the hot wallet's `0x` address. When the config holds the name (even with an empty or whitespace-only value, or one that is not a string), the signer checks it against the address derived from `HOT_WALLET_PRIVATE_KEY` (letter case ignored) and signs nothing while they differ (`WALLET_ADDRESS_MISMATCH`) | only the signer process |
| `HYPERLIQUID_WALLET_PRIVATE_KEY` | the Hyperliquid wallet's EVM private key (a wallet of its own, not the hot wallet): it signs Hyperliquid withdrawals (`withdraw3` to the hot wallet) and is the HyperCore recipient of a top-up | only the signer process |
| `HYPERLIQUID_WALLET_EVM_ADDRESS` | optional: its address, checked like `HOT_WALLET_EVM_ADDRESS`; while it differs, the signer signs nothing with the Hyperliquid wallet | only the signer process |
| `ASTER_WALLET_PRIVATE_KEY` | the Aster wallet's EVM private key (a wallet of its own, the account Aster knows): step 2 of an Aster top-up and of a withdrawal, and the withdrawal's `userSignature`; it signs no Aster request | only the signer process |
| `ASTER_WALLET_EVM_ADDRESS` | optional: its address, checked like `HOT_WALLET_EVM_ADDRESS` | only the signer process |
| `ASTER_API_WALLET_PRIVATE_KEY` | required for Aster: the private key of the Aster API wallet, which you create and approve on the Aster site for the Aster wallet's account; it signs every Aster request. Without it every Aster call answers `CREDENTIALS_NEEDED` naming it ([Hyperliquid and Aster wallets](#hyperliquid-and-aster-wallets)) | only the signer process |
| `ASTER_API_WALLET_EVM_ADDRESS` | optional: its address, checked like `HOT_WALLET_EVM_ADDRESS` | only the signer process |

The exchange keys need the reads of a top-up, the balance and account-mode reads, the transfer permission of
[Key permissions](#key-permissions) (Phase B moves USDT between each exchange's own accounts) and, to withdraw to
the hot wallet (Phase C), the withdrawal permission and the preparation of [Withdrawal permissions and the
hot-wallet address](#withdrawal-permissions-and-the-hot-wallet-address); they are IP-bound to the server. The API passphrase of OKX, Bitget and
KuCoin (`<EXCHANGE>_PASSWORD`, ccxt's `password`) is handled exactly like the key and the secret: from the same
Doppler config, or one more private card in a manual entry; kept in memory for the session only, checked by the
same format check, redacted from every log line and error, and never part of a result or message. When
the exchange refuses a key (on the six slice-2 exchanges: a ccxt authentication error), `topup_prepare` holds
`KEY_CANNOT_READ` naming every cause that answer can have: a wrong API key, secret or passphrase, this server's IP
missing from the key's IP whitelist, or the exchange's permission (in plain words) missing. fundkit asks for a read-only
**Doppler Service Token** (`dp.st.…`) through a private card (T3 Code `request_secret` with file delivery): the
value never reaches the chat, an MCP message, argv, the environment or a log. A short-lived **intake** process,
started for each delivered file, reads it once, checks it and deletes it only when it holds the card's kind of
value; the MCP process never opens a card's file. The exchange keys are downloaded from Doppler by an intake
process too (given the token over stdin), on connect and later only when a request needs an exchange whose keys
the session does not hold: it requests only the exchange names, and of those only the names of an exchange a
request needs, whichever exchanges were named when Doppler was connected (so a session connected for Binance
reads `BYBIT_APIKEY`, `BYBIT_SECRET` for a Bybit plan; the Doppler option and the token card name every
exchange secret above). It checks each value with the same format check as an exchange-key card (below) and
answers the MCP process with the accepted values and, for a value it refuses, `DOPPLER_VALUE_REFUSED` naming
the secret and why, never its value: a refused value never reaches the MCP process. The other exchanges' keys
are kept and the session is ready with them; the refused exchange keeps nothing and is named in the answer
(`refused`). When the request's own exchange is refused, that refusal is the answer; the Doppler Service Token
stays connected, and the next request for that exchange reads Doppler again, so a corrected value is taken
then. The MCP process starts a separate **signer** process,
hands it the token over stdin, and the signer alone requests `HOT_WALLET_PRIVATE_KEY` (with `HOT_WALLET_EVM_ADDRESS`). The MCP process never
holds the key; tools only show the wallet address. When the MCP client goes away (stdin reaches end-of-file),
fundkit stops the signer, forgets the credentials and exits.

The exchange keys and the Doppler session live only as long as the MCP process. When the MCP client stops the
process (for example T3 Code stops the process of a thread that has been idle for a while), the next call
starts a new process that holds nothing, and it asks for the Doppler Service Token again (`CREDENTIALS_NEEDED`).
When the signer stops and cannot be started again, the Doppler session and the exchange keys read from Doppler
are dropped; the next `CREDENTIALS_NEEDED` answer names the dropped exchanges and says to connect the Doppler
Service Token again. That note is cleared once Doppler is read successfully again.

Instead of Doppler, the exchange keys can be entered manually, one private card per value (API key, API secret,
and the API passphrase for OKX, Bitget and KuCoin). Sending still needs the Doppler Service Token, because the
signer reads the hot-wallet key from Doppler, so manual entry without a Doppler session first opens the card for
the Doppler Service Token, then the exchange key cards; on that path fundkit does not read the exchange keys
from Doppler.

Only the signer process ever fetches `HOT_WALLET_PRIVATE_KEY`; nobody is ever asked to paste it. fundkit does not
look for wallet secrets in a value: the intake checks only the format of each card. A key or secret on a card
is one word of 8 to 512 visible ASCII characters, a passphrase one of 4 to 512, and the Doppler Service Token
card takes only a value of the Doppler Service Token shape (`dp.st.…`). A Binance Ed25519/RSA or Bybit RSA
private key (PEM) cannot be entered on a card. The intake reads the raw bytes, checks them before turning them
into text, and for a value it refuses overwrites its buffer with zeros and answers the MCP process with a
refusal code and a fixed reason, never with any of the bytes. A refused value never reaches the MCP process, a
result, a log line or an error. A file whose content is not the card's kind of value (a non-token on the token
card, anything that is not an API key, secret or passphrase on a manual card, an empty file) is **left in
place**, unchanged, and the reply says so: fundkit never deletes a file it was pointed to by mistake. If such a
file was delivered for the card, delete it without opening it.

## Hyperliquid and Aster wallets

Hyperliquid and Aster have no API key pair in fundkit (spec "Hyperliquid and Aster in fundkit" v3): each has an exchange
wallet of its own, a wallet that is **not the hot wallet** and that only fundkit and your trading system use. Its key is
in the Doppler config above, read only by the signer process (with the hot-wallet key, on connect and again when a call
needs a wallet the running signer lacks); the MCP process learns only the addresses (the connect answer names them under
`exchangeWallets`). The rule of the hot-wallet key holds for each: no key reaches the MCP process, a tool result, a log
line, an error, an MCP message or a journal file, and nobody is ever asked to paste one: manual entry for Hyperliquid or
Aster is refused (`WALLET_KEY_NOT_ENTERED`), and a call without the key answers `CREDENTIALS_NEEDED` naming the missing
secret. The signer refuses a wallet whose address secret differs from its key (`WALLET_ADDRESS_MISMATCH`), whose key is
malformed (`KEY_MALFORMED`), or whose key is the hot wallet's or the other exchange wallet's (`WALLET_NOT_SEPARATE`).

**Hyperliquid.** The Hyperliquid wallet needs no native coin: its balance is read without a key, a top-up is a CCTP
transaction from the hot wallet, and a withdrawal is a signed action (Hyperliquid's agent/API wallets cannot withdraw,
so the wallet's own key signs it).

**Aster.** The Aster wallet is your Aster account (the address you log in with). It sends step 2 of a top-up (to the
Aster vault) and of a withdrawal (to the hot wallet), so it needs some **BNB on BSC or ETH on Arbitrum One** for those
network fees; fundkit checks that before step 1 and sends nothing when it is short.

Aster needs a second key as well, the **Aster API wallet** (`ASTER_API_WALLET_PRIVATE_KEY`), because Aster accepts a
request only from an API wallet that the account approved. fundkit does not create one. You do it once:

1. On the Aster site, logged in with the Aster wallet, create an API wallet on the API-wallet page and approve it for the
   account, with the **withdrawal** permission (and trading, for transfers) and an **IP whitelist** holding this server's
   IP.
2. Put its private key in the Doppler config as `ASTER_API_WALLET_PRIVATE_KEY` (and, if you like, its address as
   `ASTER_API_WALLET_EVM_ADDRESS`). It must not be the key of the Aster wallet or of another wallet of fundkit.

It signs every Aster request; the Aster wallet key signs none and still signs the on-chain transfers and each
withdrawal's `userSignature`. Without it every Aster call answers `CREDENTIALS_NEEDED` and nothing is planned, signed or
sent. What Aster answers to an API wallet that is not approved, and before the first deposit:
[Troubleshooting](troubleshooting.md#aster-answers--1000-or--5050).

The signer signs Aster requests only for the six listed requests with their own parameters
([Reference](reference.md#hyperliquid-and-aster)).

## Key permissions

One table for the eight exchanges: the API-key permission each kind of call needs, as the exchange's official
documentation names it (read 2026-12-11; each cell links its source), and whether the key's IP whitelist applies.
Withdrawals (Phase C) need the permission of the Withdrawals column, only on the keys of the exchanges you withdraw
from; [Withdrawal permissions and the hot-wallet address](#withdrawal-permissions-and-the-hot-wallet-address) says
what else each exchange needs. What the owner's live checks observed follows the table.

| Exchange | Balance and account-mode reads | Transfers | Top-up reads (deposit address, deposit history) | Withdrawals (Phase C) | IP whitelist |
| --- | --- | --- | --- | --- | --- |
| Binance | **Enable Reading**: all are `USER_DATA` endpoints, "Private account information" ([Request Security](https://github.com/binance/binance-spot-api-docs/blob/master/rest-api.md#request-security); `enableReading` in [Get API Key Permission](https://developers.binance.com/docs/wallet/account/api-key-permission)) | **Permits Universal Transfer**: "You need to enable `Permits Universal Transfer` option for the api key which requests this endpoint" ([User Universal Transfer, `spot_api.yaml`](https://github.com/binance/binance-api-swagger/blob/master/spot_api.yaml)); the history read is `USER_DATA` | **Enable Reading** (`USER_DATA`: [Capital](https://developers.binance.com/docs/wallet/capital), deposit address and deposit history) | **Enable Withdrawals**: "This option allows you to withdraw via API. You must apply the IP Access Restriction filter in order to enable withdrawals" ([Get API Key Permission](https://developers.binance.com/docs/wallet/account/api-key-permission)) | applies when the key restricts access to trusted IPs (`ipRestrict`, [Get API Key Permission](https://developers.binance.com/docs/wallet/account/api-key-permission)); another IP gets -2015 "Invalid API-key, IP, or permissions for action." ([error codes](https://developers.binance.com/docs/wallet/error-code)) |
| Bybit | the endpoint pages name no permission ([account info](https://bybit-exchange.github.io/docs/v5/account/account-info), [coin balance](https://bybit-exchange.github.io/docs/v5/asset/balance/account-coin-balance), [transferable amount](https://bybit-exchange.github.io/docs/v5/account/unified-trans-amnt)); the key's groups are in [Get API Key Information](https://bybit-exchange.github.io/docs/v5/user/apikey-info) (ContractTrade "`Order`, `Position`", Spot, Wallet, ...); a missing one answers 10005 "Permission denied, please check your API key permissions." ([error codes](https://bybit-exchange.github.io/docs/v5/error)) | **Wallet `AccountTransfer`** ([Get API Key Information](https://bybit-exchange.github.io/docs/v5/user/apikey-info); [create internal transfer](https://bybit-exchange.github.io/docs/v5/asset/transfer/create-inter-transfer)) | no permission named; the deposit address is the "MASTER account"'s, so a main-account key ([master deposit address](https://bybit-exchange.github.io/docs/v5/asset/deposit/master-deposit-addr), [deposit records](https://bybit-exchange.github.io/docs/v5/asset/deposit/deposit-record)) | **Wallet `Withdraw`** "(master account)" ([Get API Key Information](https://bybit-exchange.github.io/docs/v5/user/apikey-info)) | applies to the key's bound IPs (`ips` "IP bound", [Get API Key Information](https://bybit-exchange.github.io/docs/v5/user/apikey-info)); another IP gets 10010 "Unmatched IP, please check your API key's bound IP addresses." ([error codes](https://bybit-exchange.github.io/docs/v5/error)) |
| OKX | **Read**: "Can request and view account info such as bills and order history which need read permission" ([API key permissions](https://www.okx.com/docs-v5/en/)) | **Trade**: "Can place and cancel orders, funding transfer, make settings which need write permission" ([API key permissions](https://www.okx.com/docs-v5/en/)) | **Read** ([API key permissions](https://www.okx.com/docs-v5/en/); Funding Account "Get deposit address", "Get deposit history") | **Withdraw**: "Can make withdrawals" ([API key permissions](https://www.okx.com/docs-v5/en/)) | applies to a key linked to IP addresses: "Each API key can bind up to 20 IP addresses" ([API key security](https://www.okx.com/docs-v5/en/)) |
| Gate | **spot/margin** read (`/spot/accounts`), **perpetual contract** read (`/futures/usdt/accounts`, the futures account book), and the **`unified`** permission for `/unified/unified_mode` ("checking the `unified` permission") ([APIv4 Permissions, Unified Account](https://www.gate.com/docs/developers/apiv4/en/)) | **wallet** read-write: "Query for account records & fund transfers" ([APIv4 Permissions](https://www.gate.com/docs/developers/apiv4/en/)) | **wallet** read: "All `GET` operations are read requests" ([APIv4 Permissions](https://www.gate.com/docs/developers/apiv4/en/)) | **withdrawal** read-write: "Query cash withdrawal records & withdrawals" ([APIv4 Permissions](https://www.gate.com/docs/developers/apiv4/en/)) | applies when set: "you can attach an IP whitelist, which requires the server only accept requests from specified IPs"; "If IP whitelist is not set, the server will skip client IP validation"; `IP_FORBIDDEN` "Request IP not in whitelist" ([APIv4](https://www.gate.com/docs/developers/apiv4/en/)) |
| Bitget | **Read-only**: "Read permission authorized to query data" ([Classic REST API](https://www.bitget.com/docs/classic/rest-api)); the mode read `/api/v3/account/settings` needs "UTA mgt. (read)" ([Get Account Setting](https://www.bitget.com/docs/catalog/account/account-settings)); a missing one answers 40014 "Incorrect permissions" ([Classic error codes](https://www.bitget.com/docs/classic/error-code/restapi)) | **Transfer** (Classic): "With this permission it authorized to transfer coins between accounts" ([Classic REST API](https://www.bitget.com/docs/classic/rest-api)); **UTA mgt.** read & write (UTA, [deposit and withdrawal](https://www.bitget.com/docs/catalog/account/deposit-withdrawal)) | **Read-only** ([Classic REST API](https://www.bitget.com/docs/classic/rest-api); [deposit address](https://www.bitget.com/api-doc/spot/account/Get-Deposit-Address), [deposit records](https://www.bitget.com/api-doc/spot/wallet/Get-Deposit-Record)) | **Withdraw**: "Authorized to withdraw assets from Bitget account", "only through a whitelisted IP address" ([Classic REST API](https://www.bitget.com/docs/classic/rest-api)) | applies to a bound IP ("it is strongly recommended that you bind to an IP address", [Classic REST API](https://www.bitget.com/docs/classic/rest-api)); another IP gets 40018 "Invalid IP" or 40038 "The current ip is not in the apikey ip whitelist" ([Classic error codes](https://www.bitget.com/docs/classic/error-code/restapi)) |
| KuCoin | **General** (`/api/v1/accounts`, [`/api/ua/v2/account/mode`](https://www.kucoin.com/docs-new/v2/rest/ua/get-account-mode), [`transfer-quota`](https://www.kucoin.com/docs-new/v2/rest/ua/transfer-quota)), **Futures** (`/api/v1/account-overview`) (`x-api-permission` in KuCoin's [API specification](https://github.com/Kucoin/kucoin-universal-sdk/tree/main/spec/rest/api)) | **FlexTransfers** (`/api/v3/accounts/universal-transfer`, [`/api/ua/v2/account/transfer`](https://www.kucoin.com/docs-new/v2/rest/ua/flex-transfer)); the ledger read is General ([API specification](https://github.com/Kucoin/kucoin-universal-sdk/tree/main/spec/rest/api)) | **General** (`/api/v3/deposit-addresses`, `/api/v1/deposits`, [UA deposit address](https://www.kucoin.com/docs-new/v2/rest/ua/deposit-address)) ([API specification](https://github.com/Kucoin/kucoin-universal-sdk/tree/main/spec/rest/api)) | **Withdrawal** (`POST /api/v3/withdrawals`, [API specification](https://github.com/Kucoin/kucoin-universal-sdk/tree/main/spec/rest/api)) | applies when set: 400006 "The requested ip address is not on the api whitelist" ([spot error codes](https://www.kucoin.com/docs-new/error-code/spot)) |
| MEXC | **SPOT_ACCOUNT_READ** (`GET /api/v3/account`, [Spot V3](https://mexcdevelop.github.io/apidocs/spot_v3_en/)); futures asset: "Account reading permission" ([Futures](https://mexcdevelop.github.io/apidocs/contract_v1_en/)); one account mode | **SPOT_TRANSFER_WRITE** (transfer), **SPOT_TRANSFER_READ** (history) ([Spot V3](https://mexcdevelop.github.io/apidocs/spot_v3_en/)) | **SPOT_WITHDRAW_READ**, a read permission ([Spot V3](https://mexcdevelop.github.io/apidocs/spot_v3_en/)) | **SPOT_WITHDRAW_WRITE** ([Spot V3](https://mexcdevelop.github.io/apidocs/spot_v3_en/)) | applies to linked IPs ("Each API Key can be linked to a maximum of 10 IP addresses"): 700006 "IP non white list" ([Spot V3](https://mexcdevelop.github.io/apidocs/spot_v3_en/)); futures 406 "Accessed IP is not in the whitelist" ([Futures](https://mexcdevelop.github.io/apidocs/contract_v1_en/)) |
| WhiteBIT | the key's endpoint access ("Enable Endpoint access restrictions (select only necessary endpoints)", [Authentication](https://docs.whitebit.com/api-reference/authentication)) to `/api/v4/main-account/balance` and the collateral `balance-summary` and `summary`; one account mode | **Balance transfer** (transfer and transfer history, [transfer between balances](https://docs.whitebit.com/api-reference/account-wallet/transfer-between-balances)) | endpoint access to `/api/v4/main-account/address` and `/api/v4/main-account/history` ([Authentication](https://docs.whitebit.com/api-reference/authentication); [deposit address](https://docs.whitebit.com/api-reference/account-wallet/get-cryptocurrency-deposit-address), [history](https://docs.whitebit.com/api-reference/account-wallet/get-deposit-withdraw-history)) | endpoint access to `/api/v4/main-account/withdraw-pay` and `/api/v4/main-account/history` ([withdraw with the fee on top](https://docs.whitebit.com/api-reference/account-wallet/create-withdraw-request-with-specific-amount)) | applies when set: "Enable IP restrictions (specify up to 50 trusted IPs)" ([Authentication](https://docs.whitebit.com/api-reference/authentication)) |

Binance sources not on a page of their own: the official OpenAPI file
https://github.com/binance/binance-api-swagger/blob/master/spot_api.yaml (`POST /sapi/v1/asset/transfer`, and `GET
/sapi/v1/account/apiRestrictions`: `enableWithdrawals` "This option allows you to withdraw via API. You must apply
the IP Access Restriction filter in order to enable withdrawals"), and
https://github.com/binance/binance-spot-api-docs/blob/master/errors.md (-1002 UNAUTHORIZED "You are not authorized
to execute this request."; -2015 REJECTED_MBX_KEY "Invalid API-key, IP, or permissions for action.").

### Live checks (owner, 2026-12-11)

What the owner's keys needed in the live checks, in the exchanges' own key editors:

- **Binance:** Enable Reading, and Permits Universal Transfer: without it the transfer was rejected. The IP
  whitelist mattered: -2015 "Invalid API-key, IP, or permissions for action" until this server's IP was added.
- **Bybit:** "Unified Trading" is required: without it, reading the UNIFIED account failed with retCode 10005
  "Permission denied", and ccxt's hint naming "Account Transfer, Subaccount Transfer, Withdrawal" was misleading.
  Assets → Account Transfer for the transfers. The IP whitelist mattered: "Unmatched IP".
- **Gate:** the unified permission (shown as "Margin Trading (Unified Account)" in the key editor) is needed for
  `/unified/unified_mode`, which answered `FORBIDDEN` without it; Wallet read-write for transfers; the Spot and
  Futures permissions.
- **Bitget (Classic):** spot order read, from 40014 "need spot order read or spot order write permissions";
  futures position read, from 40014 "need future pos read or future pos write permissions"; Transfer.
- **KuCoin:** General, Unified Account, Futures Trading, Transfer.
- **OKX:** Read, Trade.
- **MEXC and WhiteBIT:** worked with the permissions the Doppler table at the top of this page already listed.

## Transfer permissions

`exchange_transfer` and the automatic transfer after a top-up (Phase B) move USDT between an exchange's deposit and
trading accounts, so each key needs that exchange's transfer permission: the Transfers column of [Key
permissions](#key-permissions). When the exchange answers its documented missing-permission code, the transfer is
`refused` with `TRANSFER_PERMISSION_MISSING` and `permission` naming it, and the answer gives the exchange's own
code and text; nothing is moved. fundkit reads that code from the exchange's own error body, also where ccxt drops
it: a Binance key without Permits Universal Transfer answers -1002 "You are not authorized to execute this
request.", which ccxt raises as `PermissionDenied` without the code. Binance's -2015 "Invalid API-key, IP, or
permissions for action." is refused the same way, and its text names every cause: the key, its IP whitelist or its
permissions. Both are HTTP `4XX` answers, which Binance documents as "used for malformed requests; the issue is on
the sender's side", unlike `5XX`, whose "execution status is UNKNOWN"
([rest-api.md](https://github.com/binance/binance-spot-api-docs/blob/master/rest-api.md)).

## Mode read permissions

Before a transfer, and before a Bitget or KuCoin top-up, fundkit reads the account mode (see
[Transfers between accounts](reference.md#transfers-between-accounts)): Binance `GET /sapi/v1/portfolio/account`,
Bybit `GET /v5/account/info`, OKX `GET /api/v5/account/config`, Gate `GET /unified/unified_mode`, Bitget `GET
/api/v3/account/settings` (a Classic account answers it with 25245 or the Classic msg, which fundkit reads as
Classic), KuCoin `GET /api/ua/v2/account/mode`; MEXC and WhiteBIT have one account mode. The permission each needs is
in the "Balance and account-mode reads" column of [Key permissions](#key-permissions). When that read fails, the
answer is `ACCOUNT_MODE_UNKNOWN` with the exchange's own error code and text.

## Withdrawal permissions and the hot-wallet address

`withdraw_confirm` (Phase C) sends USDT from the exchange to the hot wallet only: the address is the one the signer
process reports, never a tool input. Each exchange also refuses API withdrawals to an address it has not been told
about, so prepare the hot wallet's address on every exchange you withdraw from, for each network you use (BNB Smart
Chain and Arbitrum One are separate entries where the exchange keeps the address book per network). When an exchange
refuses for a missing permission the answer is `refused` with `WITHDRAW_PERMISSION_MISSING` and `permission`; for an
address it does not accept, `WITHDRAW_ADDRESS_NOT_ALLOWED` with what to do. Nothing is withdrawn on either.

| Exchange | Withdrawal permission | IP whitelist | Preparing the hot-wallet address |
| --- | --- | --- | --- |
| Binance | **Enable Withdrawals** | required: "You must apply the IP Access Restriction filter in order to enable withdrawals" ([Get API Key Permission](https://developers.binance.com/docs/wallet/account/api-key-permission)) | When the withdrawal whitelist is on, add the hot wallet to it; a new address may have to wait (-4035 "This address is not on the whitelist", -4036 "The new address needs to be withdrawn in {0} hours", [error codes](https://developers.binance.com/docs/wallet/error-code)). Accounts under the Travel Rule withdraw through another endpoint (`/sapi/v1/localentity/withdraw/apply`, [Withdraw](https://developers.binance.com/docs/wallet/capital/withdraw)), which fundkit does not use |
| Bybit | Wallet **Withdraw**, master account only ([Withdraw](https://bybit-exchange.github.io/docs/v5/asset/withdraw)) | applies to the key's bound IPs (10010) | Save the hot wallet in the address book for the chain: the address "must be saved in the address book" ([Withdraw](https://bybit-exchange.github.io/docs/v5/asset/withdraw)); 131083 "Withdraw only allowed from address book", 131098 "Withdrawal currently is not availble from new address" ([error codes](https://bybit-exchange.github.io/docs/v5/error)). Bybit documents that the withdrawal address is case sensitive and must equal the address-book entry: in the owner's live check (2026-12-12) four requests were refused with retCode 131002 while the entry was lowercase, and the fifth was accepted after the entry was saved in the mixed-case (EIP-55) form fundkit sends. One withdrawal per 10 s per coin and chain |
| OKX | **Withdraw** ([API key permissions](https://www.okx.com/docs-v5/en/)) | recommended; a key with the withdraw permission and no IP binding expires after 14 days unused ([API key](https://www.okx.com/docs-v5/en/)) | Verify the hot wallet as a withdrawal address on the website or app: "The API can only make withdrawal to verified addresses/account" ([Withdrawal](https://www.okx.com/docs-v5/en/#funding-account-rest-api-withdrawal)). Verified addresses expire after 30 days, and "Withdrawal to expired verified addresses cannot be made via API" ([changelog 2024-07-04](https://www.okx.com/docs-v5/log_en/)). In some regions OKX answers 58239 "You can't withdraw to a private wallet via API" or 58254 (a digital signature or satoshi test first); whether an API withdrawal to a private wallet can be enabled there is not settled by OKX's documents |
| Gate | **Withdrawal** read-write ([APIv4 Permissions](https://www.gate.com/docs/developers/apiv4/en/)) | applies when set | Under Security Center > Advanced Security Settings > Withdrawal Settings, "API withdrawal mode": with "Address Book Addresses Only", add the hot wallet to the address book and "first complete an on-chain withdrawal to that regular address through the Web or App"; with "Verification-Exempt Addresses Only", wait "a cooling-off period of up to 48 hours" after adding it ([Gate help, 2026-12-08](https://www.gate.com/help/guide/deposit-withdrawa/103193)). Otherwise Gate answers `ADDRESS_NOT_USED` "Address never being used in web console". In the owner's live check (2026-12-12, spot, BSC; not verified live) Gate refused with `ADDRESS_NOT_USED`, then with `INVALID_PARAM_VALUE`, and nothing was debited; fundkit now answers that label with HTTP 400 as `WITHDRAW_REFUSED` with Gate's own text |
| Bitget | **Withdraw** (Classic), **UTA withdrawal** (unified account) ([Classic withdraw](https://www.bitget.com/docs/catalog/classic-spot-account/classic-spot-account), [UTA withdrawal](https://www.bitget.com/docs/catalog/account/deposit-withdrawal)) | required: "only through a whitelisted IP address" ([Classic REST API](https://www.bitget.com/docs/classic/rest-api)) | Add the hot wallet to the address book on the website: "the address needs to be added in the address book on web" ([Classic withdraw](https://www.bitget.com/docs/catalog/classic-spot-account/classic-spot-account)); 70217 "The whitelist is turned on, withdraw address is not in addressBook". Bitget documents no waiting period for a new address. Observed in the owner's live check (2026-12-12), not documented by Bitget: three requests were refused with code 40938 while the address-book entry held the address in lowercase, and the request was accepted after the entry was saved in the mixed-case (EIP-55) form fundkit sends |
| KuCoin | **Withdrawal** (`x-api-permission`, [API specification](https://github.com/Kucoin/kucoin-universal-sdk/tree/main/spec/rest/api); [UTA withdraw](https://www.kucoin.com/docs-new/v2/rest/ua/withdrawal)) | applies when set (400006) | When the withdrawal address whitelist is on, "the address and blockchain network must match a saved favorite address, and address matching is case-sensitive" ([UTA withdraw](https://www.kucoin.com/docs-new/v2/rest/ua/withdrawal)); 331020 "New withdrawal addresses cannot be used within 24 hours of being added" ([UTA error codes](https://www.kucoin.com/docs-new/v2/error-code/uta-api)) |
| MEXC | **SPOT_WITHDRAW_WRITE** ([Spot V3](https://mexcdevelop.github.io/apidocs/spot_v3_en/)) | applies to linked IPs (700006) | When MEXC requires it, add the hot wallet to the commonly used address list for the network: 10212 "This withdrawal address is not on the commonly used address list or has been invalidated" ([Spot V3](https://mexcdevelop.github.io/apidocs/spot_v3_en/)) |
| WhiteBIT | endpoint access to `/api/v4/main-account/withdraw-pay` and `/api/v4/main-account/history`; a missing one answers HTTP 403 ([llms-full.txt](https://docs.whitebit.com/llms-full.txt)) | applies when set ([Authentication](https://docs.whitebit.com/api-reference/authentication)) | WhiteBIT documents no address book for API withdrawals; it refuses a withdrawal to one of the account's own addresses (422 code 9, [withdraw with the fee on top](https://docs.whitebit.com/api-reference/account-wallet/create-withdraw-request-with-specific-amount)). Accounts in the EEA under the Travel Rule need data fundkit does not send ([Travel Rule](https://docs.whitebit.com/concepts/travel-rule)) |

**Save the hot-wallet address exactly as fundkit reports it.** fundkit sends the hot wallet's address in its
mixed-case (EIP-55) form, as `withdraw_prepare` and the card show it. Save it in each exchange's address book in that
same form, not in lowercase: Bybit and Bitget refused withdrawals while their entry was lowercase (above).

The withdrawal permissions are only needed on the exchanges you withdraw from; the top-ups and the transfers work
without them. fundkit's tests check none of these settings live.

### Live check (owner, 2026-12-12)

The owner's live check of withdrawals (build `283d137` unless another build is named); the details are in [Withdrawals
to the hot wallet](reference.md#withdrawals-to-the-hot-wallet):

- **OKX, KuCoin:** verified live to `arrived` (earlier builds of Phase C).
- **WhiteBIT:** verified live to `arrived`; fee on top (10 requested, 10 arrived, fee 1 debited on top).
- **MEXC:** verified live to `arrived` with `deducted` (0.5 requested, 0.51 debited, 0.5 arrived).
- **Binance:** verified live to `arrived` with `deducted` (5 requested, 5.01 debited, 5 arrived).
- **Bitget** (Classic account, spot, BEP20): verified live to `arrived` with the earlier fee mode: 5 debited, 4.99
  arrived, so Bitget takes the fee out of the amount sent; its record carries the fee as `-0.01`. The fee mode
  `deducted` that fundkit now uses for Bitget is not verified live yet; a unified (UTA) Bitget account was not tested.
  Address book: observed, not documented by Bitget: code 40938 while the entry was lowercase (above).
- **Bybit** (unified account, `FUND`, BSC): the request was accepted and the fee is on top (10 requested, 10.15
  debited); address book: retCode 131002 while the entry was lowercase (above). Reading the status up to `arrived`
  is fixed after the check and not verified live yet.
- **Gate** (spot, BSC): not verified live: `ADDRESS_NOT_USED`, then `INVALID_PARAM_VALUE`; nothing was debited.
  Gate's help article 103193 (page dated 2026-12-08) says API withdrawals need the Withdrawal Settings mode "Address
  Book Addresses Only" (a regular address must first have had one manual on-chain withdrawal) or
  "Verification-Exempt Addresses Only", and that a verification-exempt (trusted) address has a cooling-off of up to 48
  hours after it is added.
