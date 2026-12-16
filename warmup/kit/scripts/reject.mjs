#!/usr/bin/env node
/**
 * One-off intentional rejection test for the Pharos warmup.
 *
 * The kit's built-in warmup sizes the "over quota" request from eth_gasPrice
 * (10 gwei on Atlantic) while FaucetSponsor reserves against the effective
 * base fee (1 gwei), so it lands under the 0.01 PHRS cap. This script pins
 * maxFeePerGas to the current base fee and uses a gasLimit large enough that
 * gasLimit * baseFee > 0.01 PHRS, producing a genuine sponsor decline.
 */
import './pin-rpc-dns.mjs';
import { ethers } from 'ethers';
import {
  createAtlanticRpc,
  loadAccountWallet,
  loadKitConfig,
} from '../lib/env_and_rpc.mjs';
import {
  WILLPAY_SIGNATURE,
  signSponsoredTransaction,
} from '../lib/sponsored_tx.js';
import {
  captureStateSnapshot,
  inspectTransactionForensics,
} from '../lib/forensics.mjs';

const GAS_LIMIT = 12_000_000n;
const ACCOUNT = 'A';

const config = await loadKitConfig();
const rpc = createAtlanticRpc(config);
const { wallet } = loadAccountWallet(ACCOUNT);
const payer = ethers.getAddress(config.contracts.faucetSponsor);
const to = payer;
const data = ethers.id('currentPeriod()').slice(0, 10);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function retry(fn, tries = 8, baseDelayMs = 1500) {
  let lastError;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (i + 1 < tries) await sleep(baseDelayMs * (i + 1));
    }
  }
  throw lastError;
}

async function pollReceipt(hash, timeoutSeconds = 120) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    const receipt = await retry(() => rpc.call('eth_getTransactionReceipt', [hash]), 3, 1000);
    if (receipt) return receipt;
    await sleep(2000);
  }
  return null;
}

try {
  const before = await retry(() => captureStateSnapshot(rpc, config, wallet.address, payer, { target: to }));
  const block = await retry(() => rpc.call('eth_getBlockByNumber', ['latest', false]));
  const baseFee = BigInt(block.baseFeePerGas);
  const nonce = before.pendingNonce;

  const tx = {
    chainId: BigInt(config.network.chainId),
    nonce,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas: baseFee,
    gasLimit: GAS_LIMIT,
    to,
    value: 0n,
    data,
    accessList: [],
    payer,
    payerData: '0x',
  };

  const iface = new ethers.Interface([`function ${WILLPAY_SIGNATURE} returns (bool)`]);
  const previewData = iface.encodeFunctionData('willPay', [
    [
      tx.chainId,
      wallet.address,
      nonce,
      tx.gasLimit,
      tx.maxFeePerGas,
      tx.maxPriorityFeePerGas,
      [[to, 0n, data]],
      '0x',
    ],
  ]);

  let preview;
  try {
    const raw = await retry(() =>
      rpc.call('eth_call', [
        { from: wallet.address, to: payer, data: previewData },
        'latest',
      ])
    );
    preview = { approved: iface.decodeFunctionResult('willPay', raw)[0], raw };
  } catch (err) {
    preview = { approved: null, error: String(err?.message || err) };
  }

  const signed = signSponsoredTransaction(wallet, tx);
  const out = {
    label: 'warmup-2-over-quota-rejection-v2',
    sender: wallet.address,
    payer,
    nonce: nonce.toString(),
    gasLimit: GAS_LIMIT.toString(),
    maxFeePerGas: tx.maxFeePerGas.toString(),
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas.toString(),
    estimatedUpfrontReserveWei: (GAS_LIMIT * baseFee).toString(),
    estimatedUpfrontReservePros: ethers.formatEther(GAS_LIMIT * baseFee),
    willPayPreview: preview,
    precomputedTxHash: signed.hash,
    snapshotBefore: before,
  };

  try {
    out.broadcastHash = await retry(() => rpc.call('eth_sendRawTransaction', [signed.raw]), 4, 2000);
    console.error(`broadcast accepted: ${out.broadcastHash}`);
  } catch (err) {
    out.outcome = 'REJECTED_BEFORE_INCLUSION';
    out.rpcError = String(err?.error?.message || err?.message || err);
    out.snapshotAfter = await retry(() =>
      captureStateSnapshot(rpc, config, wallet.address, payer, { target: to })
    );
    console.log(JSON.stringify(out, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
    process.exit(0);
  }

  const receipt = await pollReceipt(signed.hash);
  out.snapshotAfter = await retry(() =>
    captureStateSnapshot(rpc, config, wallet.address, payer, { target: to })
  );

  if (!receipt) {
    out.outcome = 'INCONCLUSIVE_TIMEOUT';
  } else {
    out.outcome = 'INCLUDED';
    out.receipt = {
      status: receipt.status,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed,
      effectiveGasPrice: receipt.effectiveGasPrice,
      type: receipt.type,
    };
    out.forensics = await retry(() =>
      inspectTransactionForensics(rpc, config, signed.hash, {
        before,
        after: out.snapshotAfter,
      })
    );
  }

  console.log(JSON.stringify(out, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
} finally {
  rpc.destroy();
}
