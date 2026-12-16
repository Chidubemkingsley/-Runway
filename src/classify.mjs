import { ethers } from 'ethers';
import { decodeSponsorLog } from './abi.mjs';

const abs = (value) => (value < 0n ? -value : value);

export async function readReceipt(rpc, hash) {
  return rpc.call('eth_getTransactionReceipt', [hash]);
}

export async function readTransaction(rpc, hash) {
  return rpc.call('eth_getTransactionByHash', [hash]);
}

async function historicalDelta(rpc, sender, blockNumber) {
  if (blockNumber <= 0n) return { deltaWei: null, source: 'genesis' };
  try {
    const [beforeHex, afterHex] = await Promise.all([
      rpc.call('eth_getBalance', [sender, ethers.toQuantity(blockNumber - 1n)]),
      rpc.call('eth_getBalance', [sender, ethers.toQuantity(blockNumber)]),
    ]);
    return { deltaWei: BigInt(afterHex) - BigInt(beforeHex), source: 'adjacent-block-state' };
  } catch {
    return { deltaWei: null, source: 'historical-state-unavailable' };
  }
}

function quotaSnapshot(snapshot, kind) {
  if (!snapshot?.sponsor) return null;
  if (kind === 'challenge') return snapshot.sponsor.remainingWei ?? null;
  if (kind === 'faucet') return snapshot.sponsor.allowanceWei ?? null;
  return null;
}

/**
 * Turns a 0x53 receipt into an explicit verdict:
 * - SPONSORED_SUCCESS
 * - APP_REVERT_SPONSOR_PAID
 * - SPONSOR_DECLINED_SENDER_PAID
 * - SELF_PAID_SUCCESS / SELF_PAID_REVERT
 * - INCLUDED_FAILED_UNATTRIBUTED
 *
 * The key distinction is approval-at-execution. A failed 0x53 receipt is not
 * enough: an approved app revert keeps the sponsor's QuotaReserved log and
 * charges the payer, while a decline rolls willPay back and charges the sender.
 */
export function classifyReceipt({ receipt, tx, before = null, after = null, config = null }) {
  if (!receipt) return { found: false, classification: 'NOT_FOUND' };
  const type = String(receipt.type || tx?.type || '0x0').toLowerCase();
  const status = Number(BigInt(receipt.status));
  const gasUsed = BigInt(receipt.gasUsed);
  const effectiveGasPrice = BigInt(receipt.effectiveGasPrice || tx?.gasPrice || tx?.maxFeePerGas || '0x0');
  const feeWei = gasUsed * effectiveGasPrice;
  const sender = ethers.getAddress(receipt.from || tx?.from);
  const to = receipt.to || tx?.to || null;
  const payer = receipt.payer || tx?.payer || null;
  const gasLimit = tx?.gas ? BigInt(tx.gas) : null;
  const maxFeePerGas = tx?.maxFeePerGas ? BigInt(tx.maxFeePerGas) : effectiveGasPrice;
  const upfrontReserveWei = gasLimit === null ? null : gasLimit * maxFeePerGas;
  const value = tx?.value ? BigInt(tx.value) : 0n;
  const blockNumber = BigInt(receipt.blockNumber);
  const logs = receipt.logs || [];
  const sponsorLogs = logs.map((log) => decodeSponsorLog(log)).filter(Boolean);
  const quotaLog = sponsorLogs.find((log) =>
    ['CHALLENGE_QUOTA_RESERVED', 'POLICY_SPONSORED', 'FAUCET_QUOTA'].includes(log.kind)
  );
  const isSponsored = type === '0x53';

  let senderDeltaWei = null;
  let deltaSource = 'unavailable';
  if (before?.sender?.balanceWei !== undefined && after?.sender?.balanceWei !== undefined) {
    senderDeltaWei = BigInt(after.sender.balanceWei) - BigInt(before.sender.balanceWei);
    deltaSource = 'pre-post-snapshot';
  } else if (before?.sender?.balanceWei !== undefined) {
    senderDeltaWei = null;
    deltaSource = 'before-only';
  }

  const senderPaidFeeWei =
    senderDeltaWei === null ? null : -senderDeltaWei - (before?.sender?.balanceWei !== undefined ? value : 0n);

  const sponsorKind = config
    ? payer && payer.toLowerCase() === config.contracts.challengeSponsor.toLowerCase()
      ? 'challenge'
      : payer && payer.toLowerCase() === config.contracts.faucetSponsor.toLowerCase()
        ? 'faucet'
        : 'other'
    : 'other';
  const quotaBefore = quotaSnapshot(before, sponsorKind);
  const quotaAfter = quotaSnapshot(after, sponsorKind);
  const quotaDeltaWei =
    quotaBefore !== null && quotaAfter !== null
      ? quotaBefore - quotaAfter
      : quotaLog?.reservedWei ?? null;

  let sponsorApproved = null;
  if (isSponsored && status === 1) sponsorApproved = true;
  else if (quotaLog) sponsorApproved = true;
  else if (senderDeltaWei !== null && senderDeltaWei === -value) sponsorApproved = true;
  else if (senderPaidFeeWei !== null && senderPaidFeeWei > 0n) sponsorApproved = false;
  else if (
    quotaBefore !== null &&
    quotaAfter !== null &&
    quotaBefore === quotaAfter &&
    gasLimit !== null &&
    gasUsed !== gasLimit
  ) {
    sponsorApproved = false;
  }

  let feeBearer = 'UNKNOWN';
  if (!isSponsored) feeBearer = 'SENDER';
  else if (sponsorApproved === true) feeBearer = 'SPONSOR';
  else if (sponsorApproved === false) feeBearer = 'SENDER';
  else if (senderDeltaWei !== null && senderDeltaWei === -value) feeBearer = 'SPONSOR';
  else if (senderPaidFeeWei !== null && senderPaidFeeWei > 0n) feeBearer = 'SENDER';

  let classification;
  if (!isSponsored) {
    classification = status === 1 ? 'SELF_PAID_SUCCESS' : 'SELF_PAID_REVERT';
  } else if (status === 1) {
    classification = 'SPONSORED_SUCCESS';
  } else if (sponsorApproved === true) {
    classification = gasLimit !== null && gasUsed === gasLimit ? 'APP_REVERT_OR_OUT_OF_GAS_SPONSOR_PAID' : 'APP_REVERT_SPONSOR_PAID';
  } else if (sponsorApproved === false) {
    classification = 'SPONSOR_DECLINED_SENDER_PAID';
  } else {
    classification = 'INCLUDED_FAILED_UNATTRIBUTED';
  }

  const senderFeeMatch =
    senderPaidFeeWei !== null && abs(senderPaidFeeWei - feeWei) <= 1n;
  const sponsorDeltaMatch = senderDeltaWei !== null && abs(senderDeltaWei + value) <= 1n;
  const quotaMatchesReservation =
    quotaLog?.reservedWei !== undefined &&
    quotaBefore !== null &&
    quotaAfter !== null &&
    quotaBefore - quotaAfter === quotaLog.reservedWei;

  const explorerBase = config?.network?.explorerUrl || config?.explorerUrl || null;
  return {
    found: true,
    txHash: receipt.transactionHash,
    blockNumber,
    blockHash: receipt.blockHash,
    transactionIndex: Number(BigInt(receipt.transactionIndex ?? '0x0')),
    type,
    status,
    statusLabel: status === 1 ? 'SUCCESS' : 'FAILED',
    sender,
    to,
    payer,
    valueWei: value,
    gasLimit,
    maxFeePerGas,
    gasUsed,
    effectiveGasPrice,
    feeWei,
    feePhrs: ethers.formatEther(feeWei),
    effectiveGasPriceGwei: ethers.formatUnits(effectiveGasPrice, 'gwei'),
    upfrontReserveWei,
    upfrontReservePhrs: upfrontReserveWei === null ? null : ethers.formatEther(upfrontReserveWei),
    senderDeltaWei,
    senderDeltaPhrs: senderDeltaWei === null ? null : ethers.formatEther(senderDeltaWei),
    senderPaidFeeWei,
    senderFeeMatch,
    sponsorApproved,
    feeBearer,
    sponsorDeltaMatch,
    classification,
    sponsorLogs,
    quotaBeforeWei: quotaBefore,
    quotaAfterWei: quotaAfter,
    quotaDeltaWei,
    quotaMatchesReservation,
    value,
    logs,
    explorerUrl: explorerBase ? `${explorerBase.replace(/\/$/, '')}/tx/${receipt.transactionHash}` : null,
    note:
      classification === 'APP_REVERT_SPONSOR_PAID'
        ? 'The sponsor approved (quota was reserved) and the target reverted. The sponsor paid the gas; the sender paid only value (zero here).'
        : classification === 'SPONSOR_DECLINED_SENDER_PAID'
          ? 'The sponsor declined. willPay writes rolled back, no QuotaReserved log exists, and the sender paid gas.'
          : null,
    deltaSource,
  };
}

export async function inspectTransaction(rpc, config, hash, { before = null, after = null } = {}) {
  const [receipt, tx] = await Promise.all([readReceipt(rpc, hash), readTransaction(rpc, hash)]);
  if (!receipt) return { found: false, txHash: hash, classification: 'NOT_FOUND' };
  let beforeUse = before;
  let afterUse = after;
  if (!beforeUse || !afterUse) {
    const sender = ethers.getAddress(receipt.from || tx?.from);
    const delta = await historicalDelta(rpc, sender, BigInt(receipt.blockNumber));
    if (delta.deltaWei !== null) {
      const blockNumber = BigInt(receipt.blockNumber);
      const beforeBalance = BigInt(await rpc.call('eth_getBalance', [sender, ethers.toQuantity(blockNumber - 1n)]));
      beforeUse = { sender: { balanceWei: beforeBalance } };
      afterUse = { sender: { balanceWei: beforeBalance + delta.deltaWei } };
    }
  }
  const classified = classifyReceipt({ receipt, tx, before: beforeUse, after: afterUse, config });
  return { ...classified, receipt, transaction: tx };
}
