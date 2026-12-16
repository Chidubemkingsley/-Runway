// SPDX-License-Identifier: Apache-2.0
// Adapted from the official Pharos sponsored-transaction starter kit.
// Pharos type 0x53 envelope encoder/decoder, verified against Atlantic testnet.
import { ethers } from 'ethers';

export const TX_TYPE = 0x53;
export const WILLPAY_SIGNATURE =
  'willPay((uint256,address,uint64,uint64,uint256,uint256,(address,uint256,bytes)[],bytes))';
export const WILLPAY_SELECTOR = '0x1e0cf379';

export function rlpUint(value) {
  const n = BigInt(value);
  if (n < 0n) throw new Error(`Negative value cannot be RLP-encoded: ${value}`);
  if (n === 0n) return '0x';
  let hex = n.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  return `0x${hex}`;
}

export function rlpSignatureScalar(hex32) {
  return rlpUint(BigInt(hex32));
}

function rlpAddress(address) {
  if (address === null || address === undefined || address === '') return '0x';
  return ethers.getAddress(address).toLowerCase();
}

function rlpAccessList(accessList) {
  return (accessList || []).map(({ address, storageKeys }) => [
    rlpAddress(address),
    (storageKeys || []).map((key) => ethers.hexlify(ethers.zeroPadValue(key, 32))),
  ]);
}

export function senderDigest(tx, payerDataBytes) {
  const payload = ethers.encodeRlp([
    rlpUint(tx.chainId),
    rlpUint(tx.nonce),
    rlpUint(tx.maxPriorityFeePerGas),
    rlpUint(tx.maxFeePerGas),
    rlpUint(tx.gasLimit),
    rlpAddress(tx.to),
    rlpUint(tx.value ?? 0n),
    ethers.hexlify(tx.data || '0x'),
    rlpAccessList(tx.accessList),
    rlpAddress(tx.payer),
    ethers.hexlify(payerDataBytes),
  ]);
  return ethers.keccak256(ethers.concat([new Uint8Array([TX_TYPE]), payload]));
}

function signDigest(wallet, digest) {
  const sig = ethers.Signature.from(wallet.signingKey.sign(digest));
  return { r: sig.r, s: sig.s, yParity: sig.yParity };
}

/**
 * Signs a type 0x53 sponsored transaction. Only the sender signs. A contract
 * payer authorizes by returning true from willPay at execution time.
 */
export function signSponsoredTransaction(senderWallet, tx) {
  if (!tx.payer) throw new Error('Contract payer address is required');
  const filled = {
    ...tx,
    value: tx.value ?? 0n,
    data: tx.data ?? '0x',
    accessList: tx.accessList ?? [],
    payerData: tx.payerData ?? '0x',
  };
  const payer = ethers.getAddress(filled.payer);
  if (payer === ethers.ZeroAddress) throw new Error('payer must not be the zero address');
  const payerData = ethers.getBytes(filled.payerData);
  const digest = senderDigest(filled, payerData);
  const { r, s, yParity } = signDigest(senderWallet, digest);

  const rawBytes = ethers.concat([
    new Uint8Array([TX_TYPE]),
    ethers.encodeRlp([
      rlpUint(filled.chainId),
      rlpUint(filled.nonce),
      rlpUint(filled.maxPriorityFeePerGas),
      rlpUint(filled.maxFeePerGas),
      rlpUint(filled.gasLimit),
      rlpAddress(filled.to),
      rlpUint(filled.value),
      ethers.hexlify(filled.data),
      rlpAccessList(filled.accessList),
      rlpAddress(payer),
      ethers.hexlify(payerData),
      rlpUint(yParity),
      rlpSignatureScalar(r),
      rlpSignatureScalar(s),
    ]),
  ]);

  return {
    raw: ethers.hexlify(rawBytes),
    hash: ethers.keccak256(rawBytes),
    sender: senderWallet.address,
    payer,
    payerData: ethers.hexlify(payerData),
    digest,
  };
}

/**
 * Decodes a signed raw 0x53 envelope and recovers the sender. Useful for
 * self-checks and for verifying an envelope before broadcasting.
 */
export function decodeSponsoredTransaction(rawHex) {
  const bytes = ethers.getBytes(rawHex);
  if (bytes.length < 2 || bytes[0] !== TX_TYPE) {
    throw new Error(`Expected type 0x53 prefix, got 0x${bytes[0]?.toString(16) ?? 'empty'}`);
  }
  const fields = ethers.decodeRlp(ethers.hexlify(bytes.slice(1)));
  if (!Array.isArray(fields) || fields.length !== 14) {
    throw new Error(`Expected 14 RLP fields in 0x53 envelope, got ${fields?.length}`);
  }
  const toBig = (hex) => (hex === '0x' ? 0n : BigInt(hex));
  const preimage = ethers.keccak256(
    ethers.concat([new Uint8Array([TX_TYPE]), ethers.encodeRlp(fields.slice(0, 11))])
  );
  const yParity = Number(toBig(fields[11]));
  const r = ethers.zeroPadValue(fields[12] === '0x' ? '0x00' : fields[12], 32);
  const s = ethers.zeroPadValue(fields[13] === '0x' ? '0x00' : fields[13], 32);
  const sender = ethers.recoverAddress(preimage, { r, s, yParity });

  return {
    type: '0x53',
    hash: ethers.keccak256(bytes),
    chainId: toBig(fields[0]),
    nonce: toBig(fields[1]),
    maxPriorityFeePerGas: toBig(fields[2]),
    maxFeePerGas: toBig(fields[3]),
    gasLimit: toBig(fields[4]),
    to: fields[5] === '0x' ? null : ethers.getAddress(fields[5]),
    value: toBig(fields[6]),
    data: fields[7],
    accessList: fields[8],
    payer: fields[9] === '0x' ? null : ethers.getAddress(fields[9]),
    payerData: fields[10],
    sender,
    upfrontMaxCostWei: toBig(fields[4]) * toBig(fields[3]),
  };
}

export function selfCheckSponsoredCodec(iterations = 256) {
  const base = ethers.Wallet.createRandom();
  for (let i = 0; i < iterations; i++) {
    const wallet = i === 0 ? base : ethers.Wallet.createRandom();
    const tx = {
      chainId: 688689n,
      nonce: BigInt(i),
      maxPriorityFeePerGas: 0n,
      maxFeePerGas: 1_000_000_000n,
      gasLimit: 150_000n,
      to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
      value: 0n,
      data: '0xa444f5e90000000000000000000000000000000000000000000000000000000000000001',
      payer: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
      payerData: i % 2 === 0 ? '0x' : '0x1234',
    };
    const signed = signSponsoredTransaction(wallet, tx);
    const decoded = decodeSponsoredTransaction(signed.raw);
    if (decoded.sender.toLowerCase() !== wallet.address.toLowerCase()) {
      throw new Error(`sender recovery failed at iteration ${i}`);
    }
    if (decoded.hash.toLowerCase() !== signed.hash.toLowerCase()) {
      throw new Error(`hash mismatch at iteration ${i}`);
    }
    if (decoded.nonce !== tx.nonce || decoded.gasLimit !== tx.gasLimit) {
      throw new Error(`field mismatch at iteration ${i}`);
    }
  }
  const willpay = new ethers.Interface([`function ${WILLPAY_SIGNATURE}`]);
  if (willpay.getFunction('willPay').selector !== WILLPAY_SELECTOR) {
    throw new Error('willPay selector mismatch');
  }
  return {
    passed: true,
    iterations,
    willPaySelector: WILLPAY_SELECTOR,
    sampleSender: base.address,
    sampleHash: signSponsoredTransaction(base, {
      chainId: 688689n,
      nonce: 0n,
      maxPriorityFeePerGas: 0n,
      maxFeePerGas: 1_000_000_000n,
      gasLimit: 150_000n,
      to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
      value: 0n,
      data: '0x',
      payer: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
      payerData: '0x',
    }).hash,
  };
}
