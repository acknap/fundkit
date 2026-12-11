# Secrets (Doppler)

Which secrets fundkit reads, which process reads each, and how a private card keeps a value out of the chat. The
short version is in the [README](../README.md#secrets).

One Doppler config holds:

| Name | What | Read by |
| --- | --- | --- |
| `BINANCE_APIKEY`, `BINANCE_SECRET` | Binance API key with reading enabled (deposit address, deposit history) and **Permits Universal Transfer** | the intake process, which hands accepted values to the MCP process |
| `BYBIT_APIKEY`, `BYBIT_SECRET` | Bybit **main-account** API key (Bybit gives deposit addresses only to main-account keys) with **AccountTransfer** | the intake process, which hands accepted values to the MCP process |
| `OKX_APIKEY`, `OKX_SECRET`, `OKX_PASSWORD` | OKX API key with the **Read** and **Trade** permissions, and its API passphrase | the intake process, which hands accepted values to the MCP process |
| `GATE_APIKEY`, `GATE_SECRET` | Gate API v4 key with **Wallet** read-write permission (its secret is 64 hex characters) | the intake process, which hands accepted values to the MCP process |
| `BITGET_APIKEY`, `BITGET_SECRET`, `BITGET_PASSWORD` | Bitget API key with the wallet read permission and **Transfer** (Classic account), or **UTA mgt.** read & write (unified account), and its API passphrase | the intake process, which hands accepted values to the MCP process |
| `KUCOIN_APIKEY`, `KUCOIN_SECRET`, `KUCOIN_PASSWORD` | KuCoin API key with the **General**, **Universal/Flex Transfer** and **Futures** permissions, and its API passphrase | the intake process, which hands accepted values to the MCP process |
| `MEXC_APIKEY`, `MEXC_SECRET` | MEXC API key with **SPOT_WITHDRAW_READ** (MEXC requires this read permission for the deposit address and deposit history reads; it does not allow withdrawals) and **SPOT_TRANSFER_WRITE**/**SPOT_TRANSFER_READ** | the intake process, which hands accepted values to the MCP process |
| `WHITEBIT_APIKEY`, `WHITEBIT_SECRET` | WhiteBIT API key with `/api/v4/main-account/address` and `/api/v4/main-account/history` enabled, and **Balance transfer** | the intake process, which hands accepted values to the MCP process |
| `WALLET_PRIVATE_KEY` | the hot wallet's EVM private key (64 hex characters, with or without `0x`) | only the signer process |
| `WALLET_EVM_ADDRESS` | optional: the hot wallet's `0x` address. When the config holds the name (even with an empty or whitespace-only value, or one that is not a string), the signer checks it against the address derived from `WALLET_PRIVATE_KEY` (letter case ignored) and signs nothing while they differ (`WALLET_ADDRESS_MISMATCH`) | only the signer process |

The exchange keys need the reads of a top-up and the transfer permission of [Transfer
permissions](#transfer-permissions) (Phase B moves USDT between each exchange's own accounts); no withdrawal
permission is needed, and they are IP-bound to the server. The API passphrase of OKX, Bitget and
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
hands it the token over stdin, and the signer alone requests `WALLET_PRIVATE_KEY` (with `WALLET_EVM_ADDRESS`). The MCP process never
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

Only the signer process ever fetches `WALLET_PRIVATE_KEY`; nobody is ever asked to paste it. fundkit does not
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

## Transfer permissions

`exchange_transfer` and the automatic transfer after a top-up (Phase B) move USDT between an exchange's deposit and
trading accounts, so each key needs that exchange's transfer permission. When the exchange answers its documented
missing-permission code, the transfer is `refused` with `TRANSFER_PERMISSION_MISSING` and `permission` naming it;
nothing is moved.

| Exchange | Permission |
| --- | --- |
| Binance | Permits Universal Transfer |
| Bybit | AccountTransfer (Wallet) |
| OKX | Trade |
| Gate | Wallet read-write |
| Bitget | Transfer (Classic account), or UTA mgt. read & write (unified account) |
| KuCoin | Universal/Flex Transfer, and Futures (the futures balance) |
| MEXC | SPOT_TRANSFER_WRITE and SPOT_TRANSFER_READ |
| WhiteBIT | Balance transfer |

## Mode read permissions

Before a transfer, and before a Bitget or KuCoin top-up, fundkit reads the account mode (see
[Transfers between accounts](reference.md#transfers-between-accounts)). When that read fails, the answer is
`ACCOUNT_MODE_UNKNOWN` with the exchange's own error code and text. Where the exchange's documentation names the
permission the read needs, it is listed here.

| Exchange | Mode read | Permission the documentation names |
| --- | --- | --- |
| Binance | `GET /sapi/v1/portfolio/account` | none: a signed USER_DATA endpoint ("An API Key is required") |
| Bybit | `GET /v5/account/info` | none named |
| OKX | `GET /api/v5/account/config` | none named |
| Gate | `GET /unified/unified_mode` | `unified` (the key permission for the `/api/v4/unified/**` API) |
| Bitget | `GET /api/v3/account/settings` | UTA mgt. (read); a Classic account answers it with 25245 or the Classic msg, which fundkit reads as Classic |
| KuCoin | `GET /api/ua/v2/account/mode` | General |
| MEXC, WhiteBIT | none (one account mode) | — |

Sources (read 2026-12-11):

- Binance, "Get Portfolio Margin Pro Account Info (USER_DATA)":
  https://developers.binance.com/docs/derivatives/portfolio-margin-pro/account/Get-Classic-Portfolio-Margin-Account-Info
- Bybit, "Get Account Info": https://bybit-exchange.github.io/docs/v5/account/account-info
- OKX, "Get account configuration": https://www.okx.com/docs-v5/en/#trading-account-rest-api-get-account-configuration
- Gate API v4, Unified Account ("checking the `unified` permission"; changelog v4.71.0, `GET /unified/unified_mode`):
  https://www.gate.com/docs/developers/apiv4/en/
- Bitget, "Get Account Setting" ("Permission: UTA mgt. (read)"):
  https://www.bitget.com/docs/catalog/account/account-settings; error codes:
  https://www.bitget.com/docs/uta/error-code/restapi and https://www.bitget.com/docs/classic/error-code/restapi
- KuCoin, "Get Account Mode" ("api-permission: General"): https://www.kucoin.com/docs-new/v2/rest/ua/get-account-mode
