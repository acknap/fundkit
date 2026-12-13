// Circle CCTP V2 for the Hyperliquid top-up (spec "Hyperliquid and Aster in fundkit" v2, decisions 5 (e), 6 and 18):
// the fixed addresses, the one call to CctpExtension.batchDepositForBurnWithAuth, its hookData, and the reading of
// a signed deposit back into its fields. Shared by the signer process (which builds the call) and the MCP process
// (which checks the signed bytes before journaling, src/record.mjs, and proves the credit, src/venues/hyperliquid.mjs).
//
// Sources (read 2026-12-13):
// - CctpExtension, verified source on Sourcify (Arbitrum One 0xA95d9c1F655341597C94393fDdc30cf3c08E4fcE):
//   batchDepositForBurnWithAuth((uint256 amount, uint256 authValidAfter, uint256 authValidBefore, bytes32
//   authNonce, uint8 v, bytes32 r, bytes32 s), (uint256 amount, uint32 destinationDomain, bytes32 mintRecipient,
//   bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)), selector 0x95878db1;
//   it calls USDC receiveWithAuthorization(msg.sender, address(this), amount, ...) and burns once per multiple of
//   the deposit amount; `token()` is the USDC address (observed on chain, criterion 13).
// - USDC (FiatTokenV2_2) EIP-3009: ReceiveWithAuthorization(address from,address to,uint256 value,uint256
//   validAfter,uint256 validBefore,bytes32 nonce), EIP-712 domain {name "USD Coin", version "2", chainId,
//   verifyingContract USDC}.
// - Hyperliquid docs, "HyperCore <> HyperEVM transfers", CCTP forwarding to HyperCore: hookData "cctp-forward"
//   (24 bytes, zero padded), version uint32 0, data length uint32 24, recipient address (20 bytes), destination dex
//   uint32 (0: perpetuals). Observed in real deposits on 2026-12-13 (for example Arbitrum transaction
//   0x5f415c181939e0baa7054953882c7387c7c56a40588c598e7ecc026b416e0147).

import {
  bytesToHex,
  decodeAbiParameters,
  encodeAbiParameters,
  getAddress,
  hexToBytes,
  pad,
  parseTransaction,
  recoverTypedDataAddress,
  toFunctionSelector,
} from 'viem';

/** Arbitrum One (chain 42161, CCTP domain 3): the USDC contract and CctpExtension (decision 6). */
export const ARBITRUM_CHAIN_ID = 42161;
export const ARBITRUM_DOMAIN = 3;
export const USDC_ARBITRUM = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
export const USDC_DECIMALS = 6;
export const USDC_DOMAIN_NAME = 'USD Coin';
export const USDC_DOMAIN_VERSION = '2';
export const CCTP_EXTENSION = '0xA95d9c1F655341597C94393fDdc30cf3c08E4fcE';
/** HyperEVM (chain 999, CCTP domain 19): CctpForwarder and CoreDepositWallet (decision 6). */
export const HYPEREVM_CHAIN_ID = 999;
export const HYPEREVM_DOMAIN = 19;
export const CCTP_FORWARDER = '0xb21D281DEdb17AE5B501F6AA8256fe38C4e45757';
export const CORE_DEPOSIT_WALLET = '0x6B9E773128f453f5c2C60935Ee2DE2CBc5390A24';
/** Decision 18 (c): fast transfer. */
export const FAST_FINALITY = 1000;
/** Decision 5 (e): the signer refuses a maximum fee above 1 USDC (in USDC units). */
export const MAX_FEE_LIMIT_UNITS = 1_000_000n;
/** Decision 18 (e): an amount below 2 USDC is refused. */
export const MIN_AMOUNT = '2';
/** Decision 18 (b): authValidBefore is the signing time plus 15 minutes. */
export const AUTH_VALIDITY_SECONDS = 15 * 60;
/** Decision 18 (c): dex 0, the perpetuals dex of HyperCore. */
export const DEX_PERPS = 0;

const FORWARD_MAGIC = 'cctp-forward';
const HOOK_LENGTH = 56;

const RECEIVE_STRUCT = {
  type: 'tuple',
  components: [
    { name: 'amount', type: 'uint256' },
    { name: 'authValidAfter', type: 'uint256' },
    { name: 'authValidBefore', type: 'uint256' },
    { name: 'authNonce', type: 'bytes32' },
    { name: 'v', type: 'uint8' },
    { name: 'r', type: 'bytes32' },
    { name: 's', type: 'bytes32' },
  ],
};
const DEPOSIT_STRUCT = {
  type: 'tuple',
  components: [
    { name: 'amount', type: 'uint256' },
    { name: 'destinationDomain', type: 'uint32' },
    { name: 'mintRecipient', type: 'bytes32' },
    { name: 'destinationCaller', type: 'bytes32' },
    { name: 'maxFee', type: 'uint256' },
    { name: 'minFinalityThreshold', type: 'uint32' },
    { name: 'hookData', type: 'bytes' },
  ],
};
const SIGNATURE =
  'batchDepositForBurnWithAuth((uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32),(uint256,uint32,bytes32,bytes32,uint256,uint32,bytes))';
export const DEPOSIT_SELECTOR = toFunctionSelector(SIGNATURE);

/** The CctpExtension ABI fundkit uses: the deposit call and token() (criterion 13). */
export const CCTP_EXTENSION_ABI = Object.freeze([
  {
    type: 'function',
    name: 'batchDepositForBurnWithAuth',
    stateMutability: 'nonpayable',
    inputs: [
      { ...RECEIVE_STRUCT, name: 'receiveWithAuthorizationData' },
      { ...DEPOSIT_STRUCT, name: 'depositForBurnData' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'token',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'address' }],
  },
]);

/** The EIP-712 types of the USDC authorization. */
export const RECEIVE_TYPES = Object.freeze({
  ReceiveWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
});

/** The EIP-712 domain of USDC on Arbitrum One (decision 6). */
export function usdcDomain() {
  return {
    name: USDC_DOMAIN_NAME,
    version: USDC_DOMAIN_VERSION,
    chainId: ARBITRUM_CHAIN_ID,
    verifyingContract: USDC_ARBITRUM,
  };
}

/** `address` left-padded to 32 bytes (lower case hex). */
export function addressWord(address) {
  return pad(getAddress(address).toLowerCase(), { size: 32 });
}

/**
 * Decision 18 (c): the 56 bytes of hookData: "cctp-forward" zero padded to 24 bytes, version uint32 0, length uint32
 * 24, the 20 bytes of `recipient`, dex uint32 `dex`.
 */
export function forwardHookData(recipient, dex = DEX_PERPS) {
  const bytes = new Uint8Array(HOOK_LENGTH);
  bytes.set(new TextEncoder().encode(FORWARD_MAGIC), 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(24, 0);
  view.setUint32(28, 24);
  bytes.set(hexToBytes(getAddress(recipient)), 32);
  view.setUint32(52, dex);
  return bytesToHex(bytes);
}

/** The recipient and dex of a hookData that has exactly the form of decision 18 (c), else null. */
export function parseHookData(hex) {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]*$/.test(hex)) return null;
  const bytes = hexToBytes(hex);
  if (bytes.length !== HOOK_LENGTH) return null;
  const magic = new TextEncoder().encode(FORWARD_MAGIC);
  for (let i = 0; i < 24; i += 1) if (bytes[i] !== (magic[i] ?? 0)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(24) !== 0 || view.getUint32(28) !== 24) return null;
  return { recipient: getAddress(bytesToHex(bytes.slice(32, 52))), dex: view.getUint32(52) };
}

/** The calldata of the deposit from its two structs (decision 18 (a)). */
export function encodeDepositCall(receive, deposit) {
  const args = encodeAbiParameters([RECEIVE_STRUCT, DEPOSIT_STRUCT], [receive, deposit]);
  return `${DEPOSIT_SELECTOR}${args.slice(2)}`;
}

/** The two structs of deposit calldata, or null when it is not a batchDepositForBurnWithAuth call. */
export function decodeDepositCall(data) {
  if (typeof data !== 'string' || data.slice(0, 10).toLowerCase() !== DEPOSIT_SELECTOR) return null;
  try {
    const [receive, deposit] = decodeAbiParameters([RECEIVE_STRUCT, DEPOSIT_STRUCT], `0x${data.slice(10)}`);
    return { receive, deposit };
  } catch {
    return null;
  }
}

/**
 * Every field of a signed CCTP deposit (`raw`) checked against decision 18 (b) and (c), the plan's amount and
 * maximum fee, the hot wallet and the Hyperliquid wallet. Returns the list of failed checks (empty when it is exactly
 * the deposit) and what it decodes to. Used by the record checks and before a signed deposit is journaled.
 */
export async function depositProblems(raw, { hotWallet, recipient, amountUnits, maxFeeUnits, signedBy }) {
  const problems = [];
  let tx;
  try {
    tx = parseTransaction(raw);
  } catch {
    return { problems: ['tx.raw does not decode as a signed transaction'], decoded: null };
  }
  if (tx.chainId !== ARBITRUM_CHAIN_ID) problems.push('tx.raw.chainId is not Arbitrum One');
  if (tx.to?.toLowerCase() !== CCTP_EXTENSION.toLowerCase()) problems.push('tx.raw.to is not CctpExtension');
  if ((tx.value ?? 0n) !== 0n) problems.push('tx.raw.value is not 0');
  if (signedBy && signedBy.toLowerCase() !== String(hotWallet).toLowerCase()) {
    problems.push("tx.raw.signer is not the plan's hot wallet");
  }
  const call = decodeDepositCall(tx.data);
  if (!call) {
    problems.push('tx.raw.function is not batchDepositForBurnWithAuth');
    return { problems, decoded: { tx, call: null } };
  }
  const { receive, deposit } = call;
  const amount = BigInt(amountUnits);
  if (receive.amount !== amount) problems.push("the authorization amount is not the plan's amount");
  if (deposit.amount !== amount) problems.push("the burn amount is not the plan's amount");
  if (receive.authValidAfter !== 0n) problems.push('authValidAfter is not 0');
  if (deposit.destinationDomain !== HYPEREVM_DOMAIN) problems.push('destinationDomain is not 19');
  const forwarder = addressWord(CCTP_FORWARDER);
  if (deposit.mintRecipient.toLowerCase() !== forwarder) problems.push('mintRecipient is not CctpForwarder');
  if (deposit.destinationCaller.toLowerCase() !== forwarder) {
    problems.push('destinationCaller is not CctpForwarder');
  }
  if (deposit.minFinalityThreshold !== FAST_FINALITY) problems.push('minFinalityThreshold is not 1000');
  if (deposit.maxFee !== BigInt(maxFeeUnits)) problems.push("maxFee is not the plan's maximum fee");
  if (deposit.maxFee > MAX_FEE_LIMIT_UNITS) problems.push('maxFee is above 1 USDC');
  const hook = parseHookData(deposit.hookData);
  if (!hook) problems.push('hookData is not the 56-byte cctp-forward form');
  else {
    if (hook.recipient.toLowerCase() !== String(recipient).toLowerCase()) {
      problems.push('the hookData recipient is not the Hyperliquid wallet');
    }
    if (hook.dex !== DEX_PERPS) problems.push('the hookData dex is not 0');
  }
  let authorizer = null;
  try {
    authorizer = await recoverTypedDataAddress({
      domain: usdcDomain(),
      types: RECEIVE_TYPES,
      primaryType: 'ReceiveWithAuthorization',
      message: {
        from: getAddress(hotWallet),
        to: CCTP_EXTENSION,
        value: receive.amount,
        validAfter: receive.authValidAfter,
        validBefore: receive.authValidBefore,
        nonce: receive.authNonce,
      },
      signature: { r: receive.r, s: receive.s, v: BigInt(receive.v) },
    });
  } catch {
    authorizer = null;
  }
  if (!authorizer || authorizer.toLowerCase() !== String(hotWallet).toLowerCase()) {
    problems.push("the ReceiveWithAuthorization signature is not the hot wallet's for CctpExtension");
  }
  return { problems, decoded: { tx, call, hook } };
}
