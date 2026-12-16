# fundkit

**Top up your own exchange accounts with USDT (USDC on Hyperliquid) from one self-custody EVM hot wallet, from a chat with Claude.**

fundkit is an MCP server for Claude Code. You ask the assistant for a top-up; fundkit reads the deposit address
from your exchange account, shows you one confirmation card, sends only after you approve it, and reports when the
exchange credits it. Nothing is ever sent without your approval on the card. It also moves USDT between each
exchange's accounts, and withdraws from an exchange to the hot wallet after a card of its own.

- **Phase A:** hot wallet → Binance, Bybit, OKX, Gate, Bitget, KuCoin, MEXC and WhiteBIT (USDT, BSC and Arbitrum One).
- **Phase B (0.1.0):** transfers between each exchange's deposit and trading accounts, without a card.
- **Phase C (0.2.0):** withdrawals from each exchange to the hot wallet ([live status](#withdrawals-to-the-hot-wallet)).
- **This release (0.3.0):** [Hyperliquid and Aster](#hyperliquid-and-aster), each with an exchange wallet of its own.

## Support

| Exchange | BSC (BEP20) | Arbitrum One |
| --- | --- | --- |
| Binance, Bybit, Gate, Bitget, KuCoin, MEXC, WhiteBIT | supported | supported |
| OKX | no (OKX lists no USDT on BSC) | supported |
| Aster | two steps (via the Aster wallet) | two steps (via the Aster wallet) |
| Hyperliquid | no | USDC only, one Circle CCTP transaction |

Only USDT (USDC for Hyperliquid; you count 1 USDC as 1 USDT, fundkit shows each amount in its own coin), only your own accounts. Bitget and KuCoin: Classic and unified (UTA) accounts. No sub-accounts, no spending limits, no automatic gas top-up: the hot wallet needs some BNB (BSC) or ETH
(Arbitrum) for the network fee; the plan shows it and the fee, and fundkit checks it again before signing. The
full table, the networks and their contracts are in the [reference](docs/reference.md#support).

## Requirements

- Node.js 22 or later, on the machine whose IP address your exchange API keys are bound to.
- Claude Code in T3 Code: the confirmation card is an MCP elicitation form, the private secret cards T3 Code's
  `request_secret` with file delivery.
- A [Doppler](https://www.doppler.com/) config with the wallet keys and your exchange API keys ([Secrets](#secrets)),
  and a hot wallet holding the USDT (or USDC) to send and some BNB or ETH for the network fee.

## Install

```sh
git clone https://github.com/pogorelov17/fundkit.git
cd fundkit
npm ci
claude mcp add fundkit -- node "$PWD/bin/fundkit.mjs" mcp
```

In Claude Code, `/mcp` then lists the `fundkit` server with the twelve tools of [Tools](#tools).

The RPC endpoints default to public nodes; set `FUNDKIT_RPC_BSC`, `FUNDKIT_RPC_ARBITRUM` or `FUNDKIT_RPC_HYPEREVM`
(read only, for the Hyperliquid proofs) to use your own, and `FUNDKIT_STATE_DIR` to move the journal
([Environment](docs/reference.md#environment)).

## Secrets

One Doppler config holds:

| Name | What |
| --- | --- |
| `<EXCHANGE>_APIKEY`, `<EXCHANGE>_SECRET` | an API key of each exchange you use (`BINANCE_`, `BYBIT_`, `OKX_`, `GATE_`, `BITGET_`, `KUCOIN_`, `MEXC_`, `WHITEBIT_`) with reading, its [transfer permission](docs/secrets.md#transfer-permissions) and, to withdraw, its [withdrawal permission](docs/secrets.md#withdrawal-permissions-and-the-hot-wallet-address), IP-bound to this server |
| `OKX_PASSWORD`, `BITGET_PASSWORD`, `KUCOIN_PASSWORD` | the API passphrase of those exchanges |
| `HOT_WALLET_PRIVATE_KEY` | the hot wallet's EVM private key, read only by fundkit's signer process |
| `HOT_WALLET_EVM_ADDRESS` | optional: the hot wallet's address; the signer signs nothing while it differs from the key's |
| `HYPERLIQUID_WALLET_PRIVATE_KEY`, `ASTER_WALLET_PRIVATE_KEY` | the key of the Hyperliquid wallet and of the Aster wallet (not the hot wallet), read only by the signer; optional `<EXCHANGE>_WALLET_EVM_ADDRESS` as above |
| `ASTER_API_WALLET_PRIVATE_KEY` | required for Aster: the key of the API wallet you create and approve on the Aster site, which signs every Aster request (optional `ASTER_API_WALLET_EVM_ADDRESS` as above): [Secrets](docs/secrets.md#hyperliquid-and-aster-wallets) |

fundkit asks for a read-only **Doppler Service Token** (`dp.st.…`) on a private card, so the value never reaches
the chat, an MCP message or a log. A separate signer process alone reads the wallet keys; the MCP process never holds
one, and nobody is ever asked to paste one. The exchange API keys can also be entered by hand, one private card per
value (the signer still needs the Doppler Service Token, so manual entry asks for it first): [Secrets](docs/secrets.md).

The exchange keys and the Doppler session last only as long as fundkit's MCP process. When the client stops that
process (T3 Code stops the process of an idle thread), the next call asks for the Doppler Service Token again:
[Credentials asked for again](docs/troubleshooting.md#credentials-asked-for-again).

## Tools

| Tool | What it does |
| --- | --- |
| `topup_prepare` | plans a top-up (`exchange`, exact decimal `amount`, optional `network`, `thenToTrading`, default `true`): reads the deposit address from your account and the hot wallet's USDT and native coin on that network; returns a plan that expires in 15 minutes, or a hold with its reason. Sends nothing |
| `topup_confirm` | opens the one confirmation card for a plan; only if you approve it, checks the plan again, signs and broadcasts exactly once, and returns the hash and an explorer link. Call it alone, never in the same batch as other tool calls |
| `topup_status` | the on-chain receipt and the exchange's deposit record by transaction hash: `pending`, `credited` (Binance: `depositLocked` until it unlocks the deposit), `held`, `failed` or `unknown`; `then`: the automatic transfer |
| `exchange_balances` | the account mode, the deposit and trading accounts, the USDT available in the one and transferable out of the other (KuCoin Classic: also the spot account), and whether a transfer is needed. Moves nothing |
| `exchange_transfer` | moves USDT at once (`to_trading` or `to_deposit`, an exact `amount` or `"max"`; KuCoin Classic: `from: "spot"`), no card: `done`, `pending`, `refused` (nothing moved) or `unknown` |
| `exchange_transfer_status` | the state of a transfer (`tr-…`) from the exchange; never sends |
| `withdraw_prepare` | plans a withdrawal to the hot wallet (`exchange`, the exact `amount` that must arrive, optional `network`; no address input): the fee, its mode, the available USDT; sends nothing |
| `withdraw_confirm` | opens the one card for a withdrawal plan; only if you approve it, checks again and sends it to the exchange exactly once |
| `withdraw_status` | `pending`, `failed`, `arrived` (the exchange's success and the USDT on chain) or `unknown`; never sends |
| `fundkit_credentials` | opens the next private card to connect Doppler or enter exchange keys by hand |
| `fundkit_secret_submit` | hands fundkit the file a private card delivered |
| `fundkit_secret_cancel` | cancels a private card; a manual entry in progress keeps nothing |

Every field of every result, and every hold and refusal code: [Reference](docs/reference.md#tools).

## Quick start

1. Ask Claude: "Top up my Binance account with 2 USDT."
2. The first time in a session, fundkit asks for the Doppler Service Token on a private card. Paste it there,
   never in the chat.
3. `topup_prepare` returns a plan: the exchange, network, deposit address (where and when it was read), amount,
   the hot wallet's USDT, the deposit minimum and `Hot-wallet BNB on BNB Smart Chain: <balance> BNB; network fee up to <fee> BNB`.
4. Claude calls `topup_confirm` in a tool call of its own. A card with every plan field opens and stays open until the
   plan expires. Approve it to send, decline or close it to send nothing.
5. Ask for the status: `topup_status` follows the transfer until the exchange credits it.

If fundkit holds instead, its answer says why in plain words and nothing is sent: for example `INSUFFICIENT_BALANCE`
or `INSUFFICIENT_GAS` (too little USDT, or BNB/ETH for the fee), `CARD_NO_ANSWER` (call `topup_confirm` again before
the plan expires), or `EARLIER_TRANSFER_UNRESOLVED`, `WALLET_BUSY`, `PLAN_CORRUPT` (`unblock` names the procedure in
[Troubleshooting](docs/troubleshooting.md)).

## How it keeps your funds safe

- One card per confirm, and only your approval on it sends; the plan's hash covers every field you saw.
- After the approval the deposit address is read again and must be identical, and the USDT balance is checked
  again; the BNB/ETH for the fee and the plan's expiry are checked once more immediately before signing.
- The signed transaction (or the withdrawal) is journaled before its single send, and never sent twice, across
  repeated calls, restarts and timeouts. An outcome fundkit cannot prove is `unknown`, never "nothing sent".

Details: [Exactly once](docs/reference.md#exactly-once) and the sections after it.

## Transfers between accounts

After a credited top-up fundkit moves the USDT to the trading account by itself (`thenToTrading`, default `true`, on the card):
on KuCoin Classic from the account the deposit landed in (`MAIN`, or spot `TRADE`), on Binance once the deposit is unlocked.
Or ask Claude "move 5 USDT to my OKX trading account" (USDT in KuCoin Classic spot: `from: "spot"`). A transfer is sent at most
once, never for more than is available, `done` only on the exchange's evidence, else `unknown`: [Transfers between accounts](docs/reference.md#transfers-between-accounts).

## Withdrawals to the hot wallet

Ask Claude "withdraw 20 USDT from Bybit to my hot wallet". The only destination is the hot wallet the signer reports;
the amount is what arrives: the fee comes on top (Binance, MEXC, Bitget and Hyperliquid take it from the amount sent,
so fundkit sends amount + fee; Gate and Aster document no fee mode, and the card says so). Only your approval on the
card sends, once. Save the hot wallet in each exchange's address book exactly as fundkit reports it (mixed case):
[Withdrawal permissions](docs/secrets.md#withdrawal-permissions-and-the-hot-wallet-address); rules, codes and the live
results of 2026-12-12: [Withdrawals to the hot wallet](docs/reference.md#withdrawals-to-the-hot-wallet).

## Hyperliquid and Aster

Each has a wallet of its own, whose key only the signer reads from Doppler. **Hyperliquid** (USDC, Arbitrum One): a
top-up is one Circle CCTP transaction from the hot wallet to the Hyperliquid wallet's perpetuals, with Circle's fee
(read before the card) shown as its maximum; `credited` only when four proofs agree (the Arbitrum receipt, Circle, the
HyperEVM mint and the Hyperliquid ledger). A withdrawal pays the hot wallet directly (1 USDC fee). **Aster** (USDT, BSC or
Arbitrum One): a top-up is two transfers (hot wallet to the Aster wallet, then to the Aster vault once the first is
mined); a withdrawal pays the Aster wallet, which then sends what arrived to the hot wallet. The Aster wallet needs
BNB or ETH for its step, and Aster requests need an API wallet that the account approved. Details: [Hyperliquid and Aster](docs/reference.md#hyperliquid-and-aster).

## Learn more

- [Reference](docs/reference.md): networks, every result field, the fee, the card, sending exactly once, every code.
- [Secrets](docs/secrets.md): the Doppler config, key permissions, private cards, the intake, refused values.
- [Troubleshooting](docs/troubleshooting.md): too little BNB or ETH, a held wallet, a stuck lock, a damaged record, an
  unknown withdrawal, a locked Binance deposit, KuCoin's spot account, Hyperliquid and Aster routes.
- [Development](docs/development.md): tests (anvil from Foundry 1.10.1), lint, format, pinned dependencies.
