import './pin-rpc-dns.mjs';
import { ethers } from 'ethers';
import { createAtlanticRpc, loadAccountWallet, loadKitConfig } from '../lib/env_and_rpc.mjs';
import { WILLPAY_SIGNATURE } from '../lib/sponsored_tx.js';

const config = await loadKitConfig();
const rpc = createAtlanticRpc(config);
const { wallet } = loadAccountWallet('A');
const payer = ethers.getAddress(config.contracts.faucetSponsor);
const to = payer;
const data = ethers.id('currentPeriod()').slice(0, 10);
const iface = new ethers.Interface([`function ${WILLPAY_SIGNATURE} returns (bool)`]);

const nonce = BigInt(await rpc.call('eth_getTransactionCount', [wallet.address, 'pending']));
const allowanceRaw = await rpc.call('eth_call', [
  {
    to: payer,
    data: new ethers.Interface(['function allowanceOf(address) view returns (uint256,uint256)']).encodeFunctionData(
      'allowanceOf',
      [wallet.address]
    ),
  },
  'latest',
]);
const [remaining] = new ethers.Interface([
  'function allowanceOf(address) view returns (uint256,uint256)',
]).decodeFunctionResult('allowanceOf', allowanceRaw);

console.log('sender', wallet.address);
console.log('nonce', nonce.toString());
console.log('allowance', ethers.formatEther(remaining), 'PHRS');

for (const gasLimit of [1_000_000n, 8_000_000n, 9_000_000n, 10_000_000n, 11_000_000n, 12_000_000n, 20_000_000n]) {
  for (const gasPrice of [0n, 1_000_000_000n]) {
    const calldata = iface.encodeFunctionData('willPay', [
      [
        BigInt(config.network.chainId),
        wallet.address,
        nonce,
        gasLimit,
        gasPrice,
        0n,
        [[to, 0n, data]],
        '0x',
      ],
    ]);
    const req = { from: wallet.address, to: payer, data: calldata };
    if (gasPrice > 0n) req.gasPrice = ethers.toQuantity(gasPrice);
    try {
      const raw = await rpc.call('eth_call', [req, 'latest']);
      const [approved] = iface.decodeFunctionResult('willPay', raw);
      console.log(
        `gasLimit=${gasLimit} gasPrice=${gasPrice} reserve=${ethers.formatEther(gasLimit * gasPrice)} -> ${approved}`
      );
    } catch (err) {
      console.log(
        `gasLimit=${gasLimit} gasPrice=${gasPrice} -> ERROR ${String(err?.error?.message || err?.message || err).slice(0, 160)}`
      );
    }
  }
}

rpc.destroy();
