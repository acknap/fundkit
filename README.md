# fundkit

**Top up your own exchange accounts with USDT from one self-custody EVM hot wallet, from a chat with Claude.**

A lightweight toolkit for moving funds between crypto wallets and exchanges.

fundkit is an MCP server for Claude Code. You ask the assistant for a top-up; fundkit reads the deposit address
from your exchange account, shows you one confirmation card, sends the on-chain transfer only after you approve
it, and reports when the exchange credits it. Nothing is ever sent without your approval on the card. It also
moves USDT between each exchange's deposit account and its trading account, on request or right after a top-up.

- **Phase A:** hot wallet → Binance, Bybit, OKX, Gate, Bitget, KuCoin, MEXC and WhiteBIT, USDT on BNB Smart Chain
  and Arbitrum One (OKX: Arbitrum One only).
- **Phase B (this release, 0.1.0):** transfers between each exchange's deposit and trading accounts, in every
  account mode, without a card.
- **Phase C (planned):** exchange withdrawals (exchange → wallet → exchange).

## Support

| Exchange | BSC (BEP20) | Arbitrum One |
| --- | --- | --- |
| Binance, Bybit, Gate, Bitget, KuCoin, MEXC, WhiteBIT | supported | supported |
| OKX | no (OKX lists no USDT on BSC) | supported |

Only USDT, only your own accounts. Bitget and KuCoin: Classic and unified (UTA) accounts. No sub-accounts, no spending limits, no automatic gas top-up: the hot wallet needs some BNB (BSC) or ETH
(Arbitrum) for the network fee; the plan shows it and the fee, and fundkit checks it again before signing. The
full table, the networks and their contracts are in the [reference](docs/reference.md#support).

## Requirements

- Node.js 22 or later, on the machine whose IP address your exchange API keys are bound to.
- Claude Code in T3 Code: the confirmation card is an MCP elicitation form, and the private secret cards are T3
  Code's `request_secret` with file delivery.
- A [Doppler](https://www.doppler.com/) config holding the hot wallet's key and your exchange API keys (reading and
  transfer between your own accounts; no withdrawal permission), see [Secrets](#secrets).
- A hot wallet holding the USDT to send and some BNB or ETH for the network fee.

## Install

```sh
git clone https://github.com/pogorelov17/fundkit.git
cd fundkit
npm ci
claude mcp add fundkit -- node "$PWD/bin/fundkit.mjs" mcp
```

In Claude Code, `/mcp` then lists the `fundkit` server with nine tools: `topup_prepare`, `topup_confirm`,
`topup_status`, `exchange_balances`, `exchange_transfer`, `exchange_transfer_status`, `fundkit_credentials`,
`fundkit_secret_submit`, `fundkit_secret_cancel`.

The RPC endpoints default to `https://bsc-dataseed.bnbchain.org` and `https://arb1.arbitrum.io/rpc`; set
`FUNDKIT_RPC_BSC` or `FUNDKIT_RPC_ARBITRUM` to use your own, and `FUNDKIT_STATE_DIR` to move the plan journal
(see [Environment](docs/reference.md#environment)).

## Secrets

One Doppler config holds:

| Name | What |
| --- | --- |
| `<EXCHANGE>_APIKEY`, `<EXCHANGE>_SECRET` | an API key of each exchange you use (`BINANCE_`, `BYBIT_`, `OKX_`, `GATE_`, `BITGET_`, `KUCOIN_`, `MEXC_`, `WHITEBIT_`) with reading and its [transfer permission](docs/secrets.md#transfer-permissions), IP-bound to this server |
| `OKX_PASSWORD`, `BITGET_PASSWORD`, `KUCOIN_PASSWORD` | the API passphrase of those exchanges |
| `WALLET_PRIVATE_KEY` | the hot wallet's EVM private key, read only by fundkit's signer process |
| `WALLET_EVM_ADDRESS` | optional: the hot wallet's address; the signer signs nothing while it differs from the key's |

fundkit asks for a read-only **Doppler Service Token** (`dp.st.…`) on a private card, so the value never reaches
the chat, an MCP message or a log. A separate signer process alone reads `WALLET_PRIVATE_KEY`; the MCP process
never holds the key, and nobody is ever asked to paste it. The exchange keys can also be entered by hand, one
private card per value; sending still needs the Doppler Service Token for the signer, so manual entry asks for it
first. Each exchange's permission, how the cards and the intake process work, and what each card takes:
[Secrets](docs/secrets.md).

The exchange keys and the Doppler session last only as long as fundkit's MCP process. When the client stops that
process (T3 Code stops the process of an idle thread), the next call asks for the Doppler Service Token again:
[Credentials asked for again](docs/troubleshooting.md#credentials-asked-for-again).

## Tools

| Tool | What it does |
| --- | --- |
| `topup_prepare` | plans a top-up (`exchange`, exact decimal `amount`, optional `network`, optional `thenToTrading`): reads the deposit address from your account and the hot wallet's USDT and native coin on that network; returns a plan that expires in 15 minutes, or a hold with its reason. Sends nothing |
| `topup_confirm` | opens the one confirmation card for a plan; only if you approve it, checks the plan again, signs and broadcasts exactly once, and returns the hash and an explorer link. Call it alone, never in the same batch as other tool calls |
| `topup_status` | the on-chain receipt and the exchange's deposit record by transaction hash: `pending`, `credited`, `held`, `failed` or `unknown` |
| `exchange_balances` | the account mode, the deposit and trading accounts, the USDT available in the one and transferable out of the other, and whether a transfer is needed. Moves nothing |
| `exchange_transfer` | moves USDT at once (`to_trading` or `to_deposit`, an exact `amount` or `"max"`), no card: `done`, `pending`, `refused` (nothing moved) or `unknown` |
| `exchange_transfer_status` | the state of a transfer (`tr-…`) from the exchange; never sends |
| `fundkit_credentials` | opens the next private card to connect Doppler or enter exchange keys by hand |
| `fundkit_secret_submit` | hands fundkit the file a private card delivered |
| `fundkit_secret_cancel` | cancels a private card; a manual entry in progress keeps nothing |

Every field of every result, and every hold and refusal code: [Reference](docs/reference.md#tools).

## Quick start

1. Ask Claude: "Top up my Binance account with 2 USDT."
2. The first time in a session, fundkit asks for the Doppler Service Token on a private card. Paste it there,
   never in the chat.
3. `topup_prepare` returns a plan. Read it: the exchange, network, deposit address (with where and when it was
   read), amount, the hot wallet's USDT on that network, the deposit minimum and the fee line
   `Hot-wallet BNB on BNB Smart Chain: <balance> BNB; network fee up to <fee> BNB`.
4. Claude calls `topup_confirm` in a tool call of its own. A card with every plan field opens and stays open until the plan
   expires. Approve it to send, decline or close it to send nothing.
5. Ask for the status: `topup_status` follows the transfer until the exchange credits it.

If fundkit holds instead, its answer says why in plain words and nothing is sent. For example:

- `INSUFFICIENT_BALANCE` or `INSUFFICIENT_GAS`: the hot wallet holds too little USDT, or too little BNB/ETH for
  the network fee. Top it up and prepare the plan again.
- `CARD_NO_ANSWER`: the card got no answer. The plan stays valid until it expires; call `topup_confirm` again.
- `EARLIER_TRANSFER_UNRESOLVED`, `WALLET_BUSY` or `PLAN_CORRUPT`: an earlier transfer, a lock or a damaged journal
  record holds the wallet or the plan; the answer's `unblock` names the procedure in
  [Troubleshooting](docs/troubleshooting.md).

## How it keeps your funds safe

- One card per confirm, and only your approval on it sends; the plan's hash covers every field you saw.
- After the approval the deposit address is read again and must be identical, and the USDT balance is checked
  again; the BNB/ETH for the fee and the plan's expiry are checked once more immediately before signing.
- The signed transaction is journaled (fsynced and read back) before its single broadcast, and a plan is never
  signed or sent twice, across repeated calls, restarts and timeouts.
- An outcome fundkit cannot prove is reported as `unknown` with the transaction hash, never as "nothing sent".

Details: [Exactly once](docs/reference.md#exactly-once) and the sections after it.

## Transfers between accounts

Ask Claude "move 5 USDT to my OKX trading account", or prepare a top-up with `thenToTrading` to move the credited
USDT once the exchange credits it (the card says so). A transfer never asks for more than the account holds or the
exchange reports as transferable, is journaled before the call and sent at most once, and is `done` only on the
exchange's own evidence; anything uncertain is `unknown` with where to check. The account pairs per exchange and
mode, and the rules: [Transfers between accounts](docs/reference.md#transfers-between-accounts).

## Learn more

- [Reference](docs/reference.md): networks and contracts, every tool result field, the network fee, the
  confirmation card and its log lines, how fundkit sends exactly once, exchange statuses and fields, and every
  hold and refusal code.
- [Secrets](docs/secrets.md): the Doppler config, each exchange's key permission, private cards and the intake
  process, and which values fundkit refuses.
- [Troubleshooting](docs/troubleshooting.md): too little BNB or ETH, unblocking a held wallet, a wallet lock that
  will not clear, and a damaged journal or transfer record.
- [Development](docs/development.md): tests (with anvil from Foundry 1.10.1), lint, format and pinned
  dependencies.
