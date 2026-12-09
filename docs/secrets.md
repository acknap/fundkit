# Secrets (Doppler)

Which secrets fundkit reads, which process reads each, and how a private card keeps a value out of the chat. The
short version is in the [README](../README.md#secrets).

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
