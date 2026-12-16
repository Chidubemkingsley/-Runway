import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  decodeSponsoredTransaction,
  rlpUint,
  selfCheckSponsoredCodec,
  signSponsoredTransaction,
  WILLPAY_SELECTOR,
} from '../src/sponsored-tx.mjs';
import { buildPaymentContext, decodeCheckPaymentResult, encodeCheckPayment } from '../src/context.mjs';

test('0x53 codec round-trips sender and hash', () => {
  const result = selfCheckSponsoredCodec(64);
  assert.equal(result.passed, true);
  assert.equal(result.willPaySelector, '0x1e0cf379');
});

test('canonical RLP integer encoding strips zeroes and encodes zero as empty', () => {
  assert.equal(rlpUint(0n), '0x');
  assert.equal(rlpUint(1n), '0x01');
  assert.equal(rlpUint(0x1234n), '0x1234');
  assert.equal(rlpUint(0x0100n), '0x0100');
});

test('willPay selector is stable', () => {
  const iface = new ethers.Interface([
    'function willPay((uint256,address,uint64,uint64,uint256,uint256,(address,uint256,bytes)[],bytes)) returns (bool)',
  ]);
  assert.equal(iface.getFunction('willPay').selector, WILLPAY_SELECTOR);
});

test('PaymentContext field order is exactly the 8-field tuple', () => {
  const ctx = buildPaymentContext({
    chainId: 688689n,
    sender: '0xAE78Ae7770437Fc890396C6883C1d85d3EdB8AE7',
    nonce: 4n,
    gasLimit: 150000n,
    maxFeePerGas: 1000000000n,
    maxPriorityFeePerGas: 0n,
    to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
    value: 0n,
    data: '0xa444f5e90000000000000000000000000000000000000000000000000000000000000001',
    payerData: '0x',
  });
  assert.equal(ctx[0], 688689n);
  assert.equal(ctx[1], '0xAE78Ae7770437Fc890396C6883C1d85d3EdB8AE7');
  assert.equal(ctx[2], 4n);
  assert.equal(ctx[3], 150000n);
  assert.equal(ctx[4], 1000000000n);
  assert.equal(ctx[5], 0n);
  assert.equal(ctx[6][0][0], '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983');
  assert.equal(ctx[6][0][1], 0n);
  assert.equal(ctx[7], '0x');
  assert.equal(encodeCheckPayment(ctx).slice(0, 10), '0xba6e0dc6');
});

test('PaymentContext clamps the effective priority fee to maxFee minus base fee', () => {
  const base = {
    chainId: 688689n,
    sender: '0xAE78Ae7770437Fc890396C6883C1d85d3EdB8AE7',
    nonce: 4n,
    gasLimit: 150000n,
    to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
    data: '0x',
  };
  const noHeadroom = buildPaymentContext({
    ...base,
    maxFeePerGas: 1000000000n,
    maxPriorityFeePerGas: 5000000000n,
    baseFeePerGas: 1000000000n,
  });
  assert.equal(noHeadroom[5], 0n);

  const capped = buildPaymentContext({
    ...base,
    maxFeePerGas: 3000000000n,
    maxPriorityFeePerGas: 5000000000n,
    baseFeePerGas: 1000000000n,
  });
  assert.equal(capped[5], 2000000000n);

  const fullTip = buildPaymentContext({
    ...base,
    maxFeePerGas: 2000000000n,
    maxPriorityFeePerGas: 1000000000n,
    baseFeePerGas: 1000000000n,
  });
  assert.equal(fullTip[5], 1000000000n);
});

test('checkPayment decision decoding maps Approved and InsufficientBudget', () => {
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const approved = decodeCheckPaymentResult(
    abi.encode(['uint8', 'uint256', 'uint256'], [0, 150000000000000n, 20000000000000000n])
  );
  assert.equal(approved.approved, true);
  assert.equal(approved.decision, 'Approved');
  assert.equal(approved.reserveWei, 150000000000000n);

  const declined = decodeCheckPaymentResult(
    abi.encode(['uint8', 'uint256', 'uint256'], [9, 150000000000000n, 0])
  );
  assert.equal(declined.approved, false);
  assert.equal(declined.decision, 'InsufficientBudget');
});

test('decodeSponsoredTransaction rejects a non-0x53 envelope', () => {
  assert.throws(() => decodeSponsoredTransaction('0x02c0'), /Expected type 0x53/);
});

test('signSponsoredTransaction rejects a zero payer', () => {
  const wallet = ethers.Wallet.createRandom();
  assert.throws(
    () =>
      signSponsoredTransaction(wallet, {
        chainId: 688689n,
        nonce: 0n,
        maxPriorityFeePerGas: 0n,
        maxFeePerGas: 1n,
        gasLimit: 21000n,
        to: wallet.address,
        value: 0n,
        data: '0x',
        payer: ethers.ZeroAddress,
        payerData: '0x',
      }),
    /payer must not be the zero address/
  );
});
