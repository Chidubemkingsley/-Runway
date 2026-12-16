import { ethers } from 'ethers';
import { signSponsoredTransaction } from './sponsored-tx.mjs';
import { captureSnapshot, toJson } from './state.mjs';
import { inspectTransaction } from './classify.mjs';
import { rpcErrorShape } from './rpc.mjs';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const OUTCOME = Object.freeze({
  PREVIEW: 'PREVIEW_ONLY',
  INCLUDED: 'INCLUDED',
  REJECTED: 'REJECTED_BEFORE_INCLUSION',
  TIMEOUT: 'INCONCLUSIVE_TIMEOUT',
});

export async function pollReceipt(rpc, hash, timeoutSeconds = 90, intervalMs = 1500) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const receipt = await rpc.call('eth_getTransactionReceipt', [hash]);
      if (receipt) return receipt;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  if (lastError) return { __error: lastError };
  return null;
}

export async function sendSponsored(
  rpc,
  config,
  plan,
  {
    broadcast = false,
    force = false,
    journalFile = null,
    timeoutSeconds = config.gas.receiptTimeoutSeconds,
  } = {}
) {
  if (!broadcast) {
    return {
      ...plan,
      outcome: OUTCOME.PREVIEW,
      note: 'Dry run only. Pass broadcast=true (CLI: --broadcast) to submit the 0x53 envelope.',
    };
  }
  if (!plan.safeToSend && !force) {
    throw new Error(
      `Refusing to sign: preflight has ${plan.blockers.length} blocker(s): ${plan.blockers
        .map((b) => b.code)
        .join(', ')}. Pass force=true only for an intentional boundary test.`
    );
  }

  const sender = ethers.getAddress(plan.sender.address);
  const sponsor = ethers.getAddress(plan.sponsor.address);
  const target = ethers.getAddress(plan.call.to);
  const value = BigInt(plan.call.value);
  const data = ethers.hexlify(plan.call.data);
  const payerData = ethers.hexlify(plan.call.payerData);
  const gasLimit = BigInt(plan.gas.gasLimit);
  const maxFeePerGas = BigInt(plan.fee.maxFeePerGas);
  const maxPriorityFeePerGas = BigInt(plan.fee.maxPriorityFeePerGas);
  const wallet = plan.wallet;
  if (!wallet) throw new Error('sendSponsored needs plan.wallet (the sender Wallet).');

  const before = await captureSnapshot(rpc, config, {
    sender,
    sponsor,
    target,
  });
  const nonce = before.sender.pendingNonce;
  const txFields = {
    chainId: BigInt(config.network.chainId),
    nonce,
    maxPriorityFeePerGas,
    maxFeePerGas,
    gasLimit,
    to: target,
    value,
    data,
    accessList: [],
    payer: sponsor,
    payerData,
  };
  const signed = signSponsoredTransaction(wallet, txFields);

  const step = {
    label: plan.label ?? null,
    chainId: config.network.chainId,
    broadcast: true,
    sender: { address: sender, slot: plan.sender.slot ?? null },
    sponsor: { address: sponsor, kind: plan.sponsor.kind },
    call: { to: target, value: value.toString(), data, selector: data.slice(0, 10), payerData },
    nonce: nonce.toString(),
    gasLimit: gasLimit.toString(),
    maxFeePerGas: maxFeePerGas.toString(),
    maxPriorityFeePerGas: maxPriorityFeePerGas.toString(),
    precomputedHash: signed.hash,
    preflight: {
      risk: plan.risk,
      safeToSend: plan.safeToSend,
      blockers: plan.blockers.map((b) => b.code),
      warnings: plan.warnings.map((w) => w.code),
      sponsorDecision: plan.sponsor.preview.decision,
      targetWouldRevert: plan.target.wouldRevert,
    },
    snapshotBefore: before,
  };

  try {
    step.broadcastHash = await rpc.call('eth_sendRawTransaction', [signed.raw]);
  } catch (err) {
    step.outcome = OUTCOME.REJECTED;
    step.rpcError = rpcErrorShape(err, [signed.hash]);
    step.snapshotAfter = await captureSnapshot(rpc, config, { sender, sponsor, target });
    await writeJournal(journalFile, step);
    return step;
  }

  const receipt = await pollReceipt(rpc, signed.hash, timeoutSeconds);
  step.snapshotAfter = await captureSnapshot(rpc, config, { sender, sponsor, target });

  if (!receipt || receipt.__error) {
    step.outcome = OUTCOME.TIMEOUT;
    step.note = receipt?.__error
      ? `Receipt polling error: ${rpcErrorShape(receipt.__error).message}. Inspect ${signed.hash} before retrying.`
      : `No receipt within ${timeoutSeconds}s. Inspect ${signed.hash} before retrying; a timeout is not a decline.`;
    await writeJournal(journalFile, step);
    return step;
  }

  step.outcome = OUTCOME.INCLUDED;
  step.receipt = receipt;
  step.inspection = await inspectTransaction(rpc, config, signed.hash, {
    before,
    after: step.snapshotAfter,
  });
  await writeJournal(journalFile, step);
  return step;
}

async function writeJournal(file, step) {
  if (!file) return;
  await mkdir(path.dirname(file), { recursive: true });
  const line = toJson({ journaledAt: new Date().toISOString(), ...step }).replace(/\n/g, ' ');
  await appendFile(file, `${line}\n`, { mode: 0o644 });
}
