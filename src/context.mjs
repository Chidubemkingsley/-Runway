import { ethers } from 'ethers';
import {
  CHALLENGE_DECISIONS,
  PAYMENT_CONTEXT_TUPLE,
  sponsorIface,
  WILLPAY_SELECTOR,
  WILLPAY_SIGNATURE,
} from './abi.mjs';

export { PAYMENT_CONTEXT_TUPLE, WILLPAY_SELECTOR, WILLPAY_SIGNATURE };

const willPayIface = new ethers.Interface([`function ${WILLPAY_SIGNATURE} returns (bool)`]);

const minBigInt = (a, b) => (a < b ? a : b);

export function normalizePayerData(payerData) {
  if (payerData === undefined || payerData === null || payerData === '') return '0x';
  return ethers.hexlify(payerData);
}

/**
 * Builds exactly the eight-field PaymentContext the node builds from a signed
 * 0x53 transaction. The order and types are consensus-critical.
 */
export function buildPaymentContext({
  chainId,
  sender,
  nonce,
  gasLimit,
  maxFeePerGas,
  maxPriorityFeePerGas = 0n,
  baseFeePerGas = null,
  to,
  value = 0n,
  data = '0x',
  payerData = '0x',
  calls = null,
}) {
  // The node passes the *effective* priority fee, i.e. the tip capped by the
  // headroom between maxFeePerGas and the block base fee. When the base fee is
  // unknown (offline tests), fall back to the configured tip.
  const effectivePriorityFeePerGas =
    baseFeePerGas === null || baseFeePerGas === undefined
      ? BigInt(maxPriorityFeePerGas)
      : BigInt(maxFeePerGas) > BigInt(baseFeePerGas)
        ? minBigInt(BigInt(maxPriorityFeePerGas), BigInt(maxFeePerGas) - BigInt(baseFeePerGas))
        : 0n;
  const callList =
    calls ??
    [
      [
        to ? ethers.getAddress(to) : ethers.ZeroAddress,
        BigInt(value),
        ethers.hexlify(data || '0x'),
      ],
    ];
  return [
    BigInt(chainId),
    ethers.getAddress(sender),
    BigInt(nonce),
    BigInt(gasLimit),
    BigInt(maxFeePerGas),
    effectivePriorityFeePerGas,
    callList.map(([callTo, callValue, callData]) => [
      ethers.getAddress(callTo),
      BigInt(callValue),
      ethers.hexlify(callData || '0x'),
    ]),
    normalizePayerData(payerData),
  ];
}

export function encodeWillPay(ctx) {
  return willPayIface.encodeFunctionData('willPay', [ctx]);
}

export function encodeCheckPayment(ctx) {
  return sponsorIface.encodeFunctionData('checkPayment', [ctx]);
}

export function decodeWillPayResult(raw) {
  const [approved] = willPayIface.decodeFunctionResult('willPay', raw);
  return Boolean(approved);
}

export function decodeCheckPaymentResult(raw) {
  const [decision, reserveWei, remainingWei] = sponsorIface.decodeFunctionResult('checkPayment', raw);
  const index = Number(decision);
  return {
    decisionIndex: index,
    decision: CHALLENGE_DECISIONS[index] ?? `Unknown(${index})`,
    approved: index === 0,
    reserveWei,
    remainingWei,
  };
}

export function encodeRun(input) {
  return ethers.Interface.from(['function run(uint256 input) returns (uint256)']).encodeFunctionData('run', [
    BigInt(input),
  ]);
}

export function encodePing() {
  return ethers.Interface.from(['function ping() returns (bool)']).encodeFunctionData('ping', []);
}

export function encodeCurrentPeriod() {
  return ethers.Interface.from(['function currentPeriod() view returns (uint256)']).encodeFunctionData(
    'currentPeriod',
    []
  );
}

export function contextSummary(ctx) {
  return {
    chainId: ctx[0].toString(),
    sender: ctx[1],
    nonce: ctx[2].toString(),
    gasLimit: ctx[3].toString(),
    maxFeePerGas: ctx[4].toString(),
    effectivePriorityFeePerGas: ctx[5].toString(),
    calls: ctx[6].map(([to, value, data]) => ({
      to,
      value: value.toString(),
      data,
      selector: data.slice(0, 10),
    })),
    payerData: ctx[7],
  };
}
