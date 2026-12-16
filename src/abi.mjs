import { ethers } from 'ethers';

export const WILLPAY_SELECTOR = '0x1e0cf379';
export const PAYMENT_CONTEXT_TUPLE =
  'tuple(uint256 chainId,address sender,uint64 nonce,uint64 gasLimit,uint256 maxFeePerGas,uint256 effectivePriorityFeePerGas,tuple(address to,uint256 value,bytes data)[] calls,bytes payerData)';
export const WILLPAY_SIGNATURE = `willPay(${PAYMENT_CONTEXT_TUPLE})`;

export const sponsorIface = new ethers.Interface([
  `function willPay(${PAYMENT_CONTEXT_TUPLE} ctx) returns (bool)`,
  `function checkPayment(${PAYMENT_CONTEXT_TUPLE} ctx) view returns (uint8 decision, uint256 reserveWei, uint256 remainingWei)`,
  'function remainingBudgetWei(address account) view returns (uint256)',
  'function granted(address account) view returns (bool)',
  'function paused() view returns (bool)',
  'function allowedTarget() view returns (address)',
  'function allowedSelector() view returns (bytes4)',
  'function maxGasLimitPerTx() view returns (uint64)',
  'function vaultStatus() view returns (uint256 lockedWei, uint256 maxGasPriceWei, uint256 pendingExitWei, uint256 exitReadyBlock)',
  'function lockedBalance() view returns (uint256)',
  'function allowanceOf(address user) view returns (uint256 remainingWei, uint256 periodId)',
  'function currentPeriod() view returns (uint256)',
  'function periodSeconds() view returns (uint256)',
  'function sponsoredTarget(address account) view returns (address)',
  'event QuotaReserved(address indexed sender, uint64 indexed nonce, uint256 reservedWei, uint256 remainingWei)',
  'event PolicySponsored(address indexed sender, address indexed target, uint256 upfrontReservedWei, uint256 remainingWei)',
]);

export const registryIface = new ethers.Interface([
  'function lockedBalanceOf(address sponsor) view returns (uint256)',
  'function maxGasPriceOf(address sponsor) view returns (uint256)',
  'function withdrawalOf(address sponsor) view returns (uint256 amount, uint256 readyBlock)',
  'function getWithdrawDelayBlocks() view returns (uint256)',
  'function paused() view returns (bool)',
]);

export const referenceAppIface = new ethers.Interface([
  'function run(uint256 input) returns (uint256)',
  'function ping() returns (bool)',
  'error ZeroInput()',
]);

export const ercErrorsIface = new ethers.Interface([
  'error Error(string)',
  'error Panic(uint256)',
]);

export const CHALLENGE_DECISIONS = Object.freeze([
  'Approved',
  'Paused',
  'WrongChain',
  'SenderMismatch',
  'NotSingleCall',
  'WrongTarget',
  'NonZeroValue',
  'WrongSelector',
  'GasLimitTooHigh',
  'InsufficientBudget',
]);

export const TOPIC_QUOTA_RESERVED = ethers.id('QuotaReserved(address,uint64,uint256,uint256)');
export const TOPIC_POLICY_SPONSORED = ethers.id('PolicySponsored(address,address,uint256,uint256)');
export const TOPIC_FAUCET_QUOTA = '0x7aeb3a6fc5527c1e9210b99d13a68b8456610b8d2d24aa64cf8ae060a911f372';
export const TOPIC_TARGETED = '0xb0cea34ae7776e233b4853d167b84e1b3c2cf280c406f3686b704fe85a9cf47b';

export function decodeRevert(data, iface = referenceAppIface) {
  if (!data || data === '0x') return null;
  try {
    const parsed = iface.parseError(data);
    if (parsed) {
      return {
        name: parsed.name,
        signature: parsed.signature,
        args: parsed.args.map((value) => (typeof value === 'bigint' ? value.toString() : String(value))),
        selector: data.slice(0, 10),
        raw: data,
      };
    }
  } catch {
    // fall through to generic decoding
  }
  try {
    const parsed = ercErrorsIface.parseError(data);
    if (parsed) {
      return {
        name: parsed.name,
        signature: parsed.signature,
        args: parsed.args.map((value) => (typeof value === 'bigint' ? value.toString() : String(value))),
        selector: data.slice(0, 10),
        raw: data,
      };
    }
  } catch {
    // ignore
  }
  return { name: 'UnknownError', signature: null, args: [], selector: data.slice(0, 10), raw: data };
}

export function extractRevertData(err) {
  const candidates = [
    err?.data,
    err?.error?.data,
    err?.info?.error?.data,
    err?.error?.data?.data,
    err?.info?.error?.data?.data,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && /^0x[0-9a-fA-F]*$/.test(value) && value.length >= 10) return value;
    if (value && typeof value === 'object' && typeof value.data === 'string' && value.data.startsWith('0x')) {
      return value.data;
    }
  }
  return null;
}

export function decodeSponsorLog(log) {
  const topic0 = String(log?.topics?.[0] || '').toLowerCase();
  const coder = ethers.AbiCoder.defaultAbiCoder();
  if (topic0 === TOPIC_QUOTA_RESERVED) {
    const sender = log.topics[1] ? ethers.getAddress(`0x${log.topics[1].slice(-40)}`) : null;
    const nonce = log.topics[2] ? BigInt(log.topics[2]) : null;
    const [reservedWei, remainingWei] = coder.decode(['uint256', 'uint256'], log.data);
    return {
      kind: 'CHALLENGE_QUOTA_RESERVED',
      payer: ethers.getAddress(log.address),
      sender,
      nonce,
      reservedWei,
      remainingWei,
    };
  }
  if (topic0 === TOPIC_POLICY_SPONSORED) {
    const sender = log.topics[1] ? ethers.getAddress(`0x${log.topics[1].slice(-40)}`) : null;
    const target = log.topics[2] ? ethers.getAddress(`0x${log.topics[2].slice(-40)}`) : null;
    const [reservedWei, remainingWei] = coder.decode(['uint256', 'uint256'], log.data);
    return { kind: 'POLICY_SPONSORED', payer: ethers.getAddress(log.address), sender, target, reservedWei, remainingWei };
  }
  if (topic0 === TOPIC_FAUCET_QUOTA) {
    const sender = log.topics[1] ? ethers.getAddress(`0x${log.topics[1].slice(-40)}`) : null;
    const period = log.topics[2] ? BigInt(log.topics[2]) : null;
    const [txCount, reservedWei, remainingWei] = coder.decode(['uint256', 'uint256', 'uint256'], log.data);
    return { kind: 'FAUCET_QUOTA', payer: ethers.getAddress(log.address), sender, period, txCount, reservedWei, remainingWei };
  }
  if (topic0 === TOPIC_TARGETED) {
    const sender = log.topics[1] ? ethers.getAddress(`0x${log.topics[1].slice(-40)}`) : null;
    const target = log.topics[2] ? ethers.getAddress(`0x${log.topics[2].slice(-40)}`) : null;
    return { kind: 'TARGETED_SPONSORED', payer: ethers.getAddress(log.address), sender, target };
  }
  return null;
}
