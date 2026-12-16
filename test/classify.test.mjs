import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { classifyReceipt } from '../src/classify.mjs';
import { chooseFee } from '../src/preflight.mjs';

const config = {
  network: { chainId: 688689 },
  contracts: {
    challengeSponsor: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
    faucetSponsor: '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356',
    referenceApp: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
    sponsorRegistry: '0x6971878d08a820dcd2ac83a879752788ade4f6c5',
  },
  explorerUrl: 'https://atlantic.pharosscan.xyz',
};

const sender = '0xAE78Ae7770437Fc890396C6883C1d85d3EdB8AE7';
const payer = config.contracts.challengeSponsor;
const target = config.contracts.referenceApp;
const txHash = '0x' + 'ab'.repeat(32);
const blockHash = '0x' + 'cd'.repeat(32);
const abi = ethers.AbiCoder.defaultAbiCoder();

function receipt({ status = 1, logs = [], gasUsed = 34000n, effectiveGasPrice = 1000000000n, type = '0x53' }) {
  return {
    transactionHash: txHash,
    blockNumber: '0x20e5ca7',
    blockHash,
    transactionIndex: '0x0',
    type,
    status: status === 1 ? '0x1' : '0x0',
    from: sender,
    to: target,
    payer,
    gasUsed: ethers.toQuantity(gasUsed),
    effectiveGasPrice: ethers.toQuantity(effectiveGasPrice),
    logs,
  };
}

function tx({ gasLimit = 150000n, maxFeePerGas = 1000000000n, value = 0n } = {}) {
  return {
    hash: txHash,
    type: '0x53',
    from: sender,
    to: target,
    payer,
    gas: ethers.toQuantity(gasLimit),
    maxFeePerGas: ethers.toQuantity(maxFeePerGas),
    value: ethers.toQuantity(value),
    nonce: '0x4',
  };
}

function quotaLog(reservedWei, remainingWei, nonce = 4n) {
  return {
    address: payer,
    topics: [
      ethers.id('QuotaReserved(address,uint64,uint256,uint256)'),
      ethers.zeroPadValue(sender, 32),
      ethers.zeroPadValue(ethers.toBeHex(nonce), 32),
    ],
    data: abi.encode(['uint256', 'uint256'], [reservedWei, remainingWei]),
  };
}

function beforeAfter({ beforeQuota = 20000000000000000n, afterQuota = beforeQuota, beforeBalance = 69979000000000000n, afterBalance = beforeBalance }) {
  return {
    before: {
      sender: { balanceWei: beforeBalance },
      sponsor: { remainingWei: beforeQuota },
    },
    after: {
      sender: { balanceWei: afterBalance },
      sponsor: { remainingWei: afterQuota },
    },
  };
}

test('successful 0x53 is attributed to the sponsor', () => {
  const snapshots = beforeAfter({ afterQuota: 20000000000000000n - 150000000000000n });
  const result = classifyReceipt({
    receipt: receipt({ status: 1, logs: [quotaLog(150000000000000n, 19850000000000000n)] }),
    tx: tx(),
    ...snapshots,
    config,
  });
  assert.equal(result.classification, 'SPONSORED_SUCCESS');
  assert.equal(result.sponsorApproved, true);
  assert.equal(result.feeBearer, 'SPONSOR');
  assert.equal(result.senderDeltaWei, 0n);
  assert.equal(result.quotaDeltaWei, 150000000000000n);
});

test('included sponsor decline has no quota log and charges the sender', () => {
  const fee = 31070000000000n;
  const snapshots = beforeAfter({ afterBalance: 69979000000000000n - fee });
  const result = classifyReceipt({
    receipt: receipt({ status: 0, logs: [], gasUsed: 31070n }),
    tx: tx({ gasLimit: 12000000n, maxFeePerGas: 1000000000n }),
    ...snapshots,
    config,
  });
  assert.equal(result.classification, 'SPONSOR_DECLINED_SENDER_PAID');
  assert.equal(result.sponsorApproved, false);
  assert.equal(result.feeBearer, 'SENDER');
  assert.equal(result.senderDeltaWei, -fee);
  assert.equal(result.quotaDeltaWei, 0n);
  assert.equal(result.senderFeeMatch, true);
});

test('approved application revert keeps the quota log and charges the sponsor', () => {
  const reserve = 150000000000000n;
  const snapshots = beforeAfter({ afterQuota: 20000000000000000n - reserve });
  const result = classifyReceipt({
    receipt: receipt({ status: 0, logs: [quotaLog(reserve, 19850000000000000n)], gasUsed: 34233n }),
    tx: tx({ gasLimit: 150000n }),
    ...snapshots,
    config,
  });
  assert.equal(result.classification, 'APP_REVERT_SPONSOR_PAID');
  assert.equal(result.sponsorApproved, true);
  assert.equal(result.feeBearer, 'SPONSOR');
  assert.equal(result.senderDeltaWei, 0n);
  assert.equal(result.quotaMatchesReservation, true);
});

test('ordinary self-paid transaction is not called a sponsored decline', () => {
  const fee = 21000000000000n;
  const snapshots = beforeAfter({ afterBalance: 69979000000000000n - fee });
  const result = classifyReceipt({
    receipt: receipt({ status: 1, type: '0x2', gasUsed: 21000n }),
    tx: tx({ gasLimit: 21000n }),
    ...snapshots,
    config,
  });
  assert.equal(result.classification, 'SELF_PAID_SUCCESS');
  assert.equal(result.feeBearer, 'SENDER');
});

test('base-fee sizing keeps quota reservation small', () => {
  const network = {
    baseFeePerGas: 1000000000n,
    networkGasPrice: 10000000000n,
  };
  const fee = chooseFee(network, { gas: { defaultMaxFeeGwei: null, defaultTipGwei: '0' } });
  assert.equal(fee.maxFeePerGas, 1000000000n);
  assert.ok(fee.warnings.some((warning) => warning.code === 'QUOTA_OVER_RESERVATION') === false);
  assert.ok(fee.warnings.some((warning) => warning.code === 'GAS_PRICE_ORACLE_HIGH'));
});

test('an explicit maxFee below the base fee is raised to the base fee', () => {
  const network = { baseFeePerGas: 2000000000n, networkGasPrice: 2000000000n };
  const fee = chooseFee(network, { gas: { defaultMaxFeeGwei: null, defaultTipGwei: '0' } }, { maxFeeGwei: '1' });
  assert.equal(fee.maxFeePerGas, 2000000000n);
});
