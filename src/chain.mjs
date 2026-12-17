// On-chain reads and the broadcast, through a viem public client per network. No retries: a raw
// transaction is sent at most once by fundkit, and any failed broadcast is reported as unknown.

import {
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  http,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from 'viem';
import { hold } from './errors.mjs';
import { rpcUrl } from './networks.mjs';

const RPC_TIMEOUT_MS = 20_000;

/** A short, plain description of a viem error (never a secret: the MCP process holds no key). */
export function errorText(error) {
  return String(error?.shortMessage ?? error?.message ?? 'unknown error').split('\n')[0];
}

/**
 * The node's own words for a failed RPC call: viem's `details` (the JSON-RPC error message the
 * node answered), else the short description; first line, at most 300 characters.
 */
export function nodeText(error) {
  const details = typeof error?.details === 'string' && error.details.trim() ? error.details : null;
  return (details ?? errorText(error)).split('\n')[0].slice(0, 300);
}

function findCause(error, type) {
  return typeof error?.walk === 'function' ? error.walk((cause) => cause instanceof type) : null;
}

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

/** Whether `value` is a well-formed transaction hash equal to `hash` (case-insensitive). */
function isHash(value, hash) {
  return typeof value === 'string' && TX_HASH.test(value) && value.toLowerCase() === hash.toLowerCase();
}

export function isInsufficientFunds(error) {
  const text = `${error?.shortMessage ?? ''} ${error?.details ?? ''} ${error?.message ?? ''}`;
  return /insufficient funds|insufficient balance for transfer|gas required exceeds allowance/i.test(text);
}

/** Both native coins (BNB on BSC, ETH on Arbitrum One) have 18 decimals. */
export const NATIVE_DECIMALS = 18;

/** The gas limit fundkit signs with for a transfer whose estimate is `estimate`: estimate x 1.2. */
export function gasLimitFor(estimate) {
  return (estimate * 12n) / 10n;
}

/**
 * The most the network fee can be for `gasLimit` with `fees` (from `fees()`), in wei:
 * gasLimit x maxFeePerGas, or gasLimit x gasPrice on a chain without a base fee.
 */
export function maxNetworkFee(gasLimit, fees) {
  return gasLimit * (fees.maxFeePerGas ?? fees.gasPrice);
}

/** topic0 of the ERC-20 event Transfer(address indexed from, address indexed to, uint256 value). */
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** The 20-byte address in a 32-byte log topic, checksummed, or null when the topic is not one. */
function topicAddress(topic) {
  if (typeof topic !== 'string' || !/^0x0{24}[0-9a-fA-F]{40}$/.test(topic)) return null;
  return getAddress(`0x${topic.slice(26)}`);
}

/**
 * Phase C, decision 8: the ERC-20 Transfer events of `token` in a receipt's logs, as {from, to, value (bigint)};
 * a log of another contract, another event, or a malformed one is not a transfer of the token.
 */
export function tokenTransfers(receipt, token) {
  const transfers = [];
  for (const log of Array.isArray(receipt?.logs) ? receipt.logs : []) {
    if (typeof log?.address !== 'string' || log.address.toLowerCase() !== token.toLowerCase()) continue;
    const topics = Array.isArray(log.topics) ? log.topics : [];
    if (topics.length !== 3 || String(topics[0]).toLowerCase() !== TRANSFER_TOPIC) continue;
    const from = topicAddress(topics[1]);
    const to = topicAddress(topics[2]);
    if (!from || !to || typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(log.data)) continue;
    transfers.push({ from, to, value: BigInt(log.data) });
  }
  return transfers;
}

export function createChain(network, { env = process.env } = {}) {
  const url = rpcUrl(network, env);
  const client = createPublicClient({ transport: http(url, { retryCount: 0, timeout: RPC_TIMEOUT_MS }) });

  async function read(what, fn) {
    try {
      return await fn();
    } catch (error) {
      throw hold('RPC_UNAVAILABLE', `could not read ${what} on ${network.label} (${errorText(error)})`);
    }
  }

  return {
    network,
    url,

    /** Hold unless the RPC endpoint serves this network's chain id. */
    async checkChainId() {
      const id = await read('the chain id', () => client.getChainId());
      if (id !== network.chainId) {
        throw hold(
          'RPC_WRONG_CHAIN',
          `the RPC endpoint for ${network.label} serves chain id ${id}, not ${network.chainId}`,
        );
      }
    },

    // `token` (spec "Hyperliquid and Aster in fundkit" v2, decision 7): a plan's token object; USDT when omitted.
    tokenDecimals(token = null) {
      return read(`the ${token?.symbol ?? 'USDT'} decimals`, () =>
        client.readContract({
          address: token?.contract ?? network.usdt,
          abi: erc20Abi,
          functionName: 'decimals',
        }),
      );
    },

    tokenBalance(owner, token = null) {
      return read(`the ${token?.symbol ?? 'USDT'} balance`, () =>
        client.readContract({
          address: token?.contract ?? network.usdt,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [owner],
        }),
      );
    },

    /** The native coin balance of `owner` in wei (BNB on BSC, ETH on Arbitrum One). */
    nativeBalance(owner) {
      return read(`the ${network.nativeSymbol} balance`, () => client.getBalance({ address: owner }));
    },

    nonce(address) {
      return read('the nonce', () => client.getTransactionCount({ address, blockTag: 'pending' }));
    },

    /** How many transactions of `address` are mined (its next unused nonce in the latest block). */
    confirmedNonce(address) {
      return read('the nonce', () => client.getTransactionCount({ address, blockTag: 'latest' }));
    },

    /** {gasPrice} on a chain without a base fee, else {maxFeePerGas, maxPriorityFeePerGas}. */
    async fees() {
      return read('the network fee', async () => {
        const block = await client.getBlock({ blockTag: 'latest' });
        if (block.baseFeePerGas === null || block.baseFeePerGas === undefined) {
          return { gasPrice: await client.getGasPrice() };
        }
        const { maxFeePerGas, maxPriorityFeePerGas } = await client.estimateFeesPerGas({ type: 'eip1559' });
        return { maxFeePerGas, maxPriorityFeePerGas };
      });
    },

    /** Gas for transfer(to, amount) of `token` (USDT when omitted) from `from`; throws the viem error on failure. */
    estimateTransferGas({ from, to, amountUnits, token = null }) {
      const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amountUnits] });
      return client.estimateGas({ account: from, to: token?.contract ?? network.usdt, data });
    },

    /** The block of `blockNumber` (its timestamp), for the CCTP proofs. */
    block(blockNumber) {
      return read('a block', () => client.getBlock({ blockNumber: BigInt(blockNumber) }));
    },

    /** A view call: `readContract` with the RPC_UNAVAILABLE hold of every read. */
    call(what, request) {
      return read(what, () => client.readContract(request));
    },

    /**
     * Send the signed transaction once. Throws the viem error on any failure; the caller treats
     * every failure as an unknown outcome (the node may have taken the transaction anyway).
     */
    broadcast(raw) {
      return client.sendRawTransaction({ serializedTransaction: raw });
    },

    /**
     * The receipt, or null while the transaction is not mined. A receipt whose `transactionHash`
     * is not a well-formed hash equal to `hash` is not this transaction's: RPC_RECEIPT_MISMATCH.
     */
    async receipt(hash) {
      let receipt;
      try {
        receipt = await client.getTransactionReceipt({ hash });
      } catch (error) {
        if (
          findCause(error, TransactionReceiptNotFoundError) ||
          error instanceof TransactionReceiptNotFoundError
        ) {
          return null;
        }
        throw hold('RPC_UNAVAILABLE', `could not read the receipt on ${network.label} (${errorText(error)})`);
      }
      if (receipt && !isHash(receipt.transactionHash, hash)) {
        throw hold(
          'RPC_RECEIPT_MISMATCH',
          `the RPC node on ${network.label} answered the receipt request for ${hash} with a receipt for ` +
            `${JSON.stringify(receipt.transactionHash ?? null)}, so it is not used`,
        );
      }
      return receipt;
    },

    /**
     * The transaction as the node knows it (mempool or chain), or null. One whose `hash` is not a
     * well-formed hash equal to `hash` is not this transaction: RPC_TRANSACTION_MISMATCH.
     */
    async transaction(hash) {
      let transaction;
      try {
        transaction = await client.getTransaction({ hash });
      } catch (error) {
        if (findCause(error, TransactionNotFoundError) || error instanceof TransactionNotFoundError) {
          return null;
        }
        throw hold(
          'RPC_UNAVAILABLE',
          `could not read the transaction on ${network.label} (${errorText(error)})`,
        );
      }
      if (transaction && !isHash(transaction.hash, hash)) {
        throw hold(
          'RPC_TRANSACTION_MISMATCH',
          `the RPC node on ${network.label} answered the request for transaction ${hash} with ` +
            `${JSON.stringify(transaction.hash ?? null)}, so it is not used`,
        );
      }
      return transaction;
    },
  };
}
