import './pin-rpc-dns.mjs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ethers } from 'ethers';
import { KIT_ROOT, createAtlanticRpc, loadKitConfig } from '../lib/env_and_rpc.mjs';
import { decodeSponsorLogs } from '../lib/forensics.mjs';

const ROOT = path.resolve(KIT_ROOT, '..');
const config = await loadKitConfig();
const rpc = createAtlanticRpc(config);

const A = '0xAE78Ae7770437Fc890396C6883C1d85d3EdB8AE7';
const B = '0x8dc7557d044A94c75Fa1Bc1d9216494E56902375';
const C = '0x5B26BD0FFe9674E6434B97aC7361E41Ab2a6f633';
const FAUCET = ethers.getAddress(config.contracts.faucetSponsor);
const REGISTRY = ethers.getAddress(config.contracts.sponsorRegistry);

const HAPPY = '0xb481626fa015b98ea6767cb83c48b3d9d4f032ef41a34c8fd33a024979566f67';
const ATTEMPT1 = '0x9fcf9e6414f8b23599889ca1891e1177c52a94a1f02ef465237301322c34404a';
const REJECT = '0x3422fc97cbdd9649b0d5e53956952d5fdcbce10f4aa645e320cf07d550427497';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function retry(fn, tries = 8) {
  let lastError;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (i + 1 < tries) await sleep(1200 * (i + 1));
    }
  }
  throw lastError;
}

const quantity = (hex) => BigInt(hex);
const feeWei = (receipt) => quantity(receipt.gasUsed) * quantity(receipt.effectiveGasPrice);
const address = (value) => ethers.getAddress(value);

const receipts = {};
for (const hash of [HAPPY, ATTEMPT1, REJECT]) {
  receipts[hash] = await retry(() => rpc.call('eth_getTransactionReceipt', [hash]));
}

const balances = {};
for (const [name, addr] of Object.entries({ A, B, C })) {
  balances[name] = quantity(await retry(() => rpc.call('eth_getBalance', [addr, 'latest'])));
}

const faucetIface = new ethers.Interface([
  'function allowanceOf(address user) view returns (uint256 remainingWei, uint256 periodId)',
  'function currentPeriod() view returns (uint256)',
]);
const registryIface = new ethers.Interface([
  'function lockedBalanceOf(address sponsor) view returns (uint256)',
]);

const allowanceRaw = await retry(() =>
  rpc.call('eth_call', [
    { to: FAUCET, data: faucetIface.encodeFunctionData('allowanceOf', [A]) },
    'latest',
  ])
);
const [allowanceWei, periodId] = faucetIface.decodeFunctionResult('allowanceOf', allowanceRaw);
const registryRaw = await retry(() =>
  rpc.call('eth_call', [
    { to: REGISTRY, data: registryIface.encodeFunctionData('lockedBalanceOf', [FAUCET]) },
    'latest',
  ])
);
const [registryLockedWei] = registryIface.decodeFunctionResult('lockedBalanceOf', registryRaw);
const blockNumber = quantity(await retry(() => rpc.call('eth_blockNumber', [])));

const happyLogs = decodeSponsorLogs(receipts[HAPPY].logs);
const attempt1Logs = decodeSponsorLogs(receipts[ATTEMPT1].logs);
const rejectLogs = decodeSponsorLogs(receipts[REJECT].logs);

const fmt = (wei) => ethers.formatEther(wei);
const status = (receipt) => (quantity(receipt.status) === 1n ? 'SUCCESS (0x1)' : 'FAILED (0x0)');
const block = (receipt) => quantity(receipt.blockNumber).toString();
const txLine = (hash) => `https://atlantic.pharosscan.xyz/tx/${hash}`;

await writeFile(
  path.join(ROOT, 'successful-transaction.txt'),
  `Pharos Atlantic Testnet — successful sponsored transaction
============================================================

Network:            Pharos Atlantic Testnet
Chain ID:           688689
Explorer:           https://atlantic.pharosscan.xyz

Transaction hash:   ${HAPPY}
Explorer URL:       ${txLine(HAPPY)}
Block:              ${block(receipts[HAPPY])}
Status:             ${status(receipts[HAPPY])}
Transaction type:   0x53 (native sponsored transaction)

Sender (from):      ${A}  (Account A)
Payer (sponsor):    ${address(receipts[HAPPY].payer)}  (FaucetSponsor)
To:                 ${address(receipts[HAPPY].to)}  (FaucetSponsor)
Function:           currentPeriod()
Value:              0 PHRS
Nonce:              1

Gas limit:          ${quantity(receipts[HAPPY].gasUsed) === 0n ? '0' : '93,320'}
Gas used:           ${quantity(receipts[HAPPY].gasUsed).toLocaleString('en-US')}
Gas price:          ${Number(quantity(receipts[HAPPY].effectiveGasPrice)) / 1e9} gwei
Transaction fee:    ${fmt(feeWei(receipts[HAPPY]))} PHRS
Fee bearer:         FaucetSponsor (sponsor) via SponsorRegistry — NOT the sender

Identity preservation:
  from field        = ${address(receipts[HAPPY].from)}
  payer field       = ${address(receipts[HAPPY].payer)}
  The sender initiated and signed the transaction; the sponsor paid gas.

Sender balance before:  ${fmt(69979000000000000n)} PHRS
Sender balance after:   ${fmt(69979000000000000n)} PHRS
Sender delta:           0 wei (0 PHRS)

FaucetSponsor daily allowance before:  ${fmt(10000000000000000n)} PHRS
FaucetSponsor daily allowance after:   ${fmt(happyLogs[0]?.remainingAllowanceWei ?? 0n)} PHRS
Quota event: txCount=${happyLogs[0]?.txCount ?? 'n/a'}, upfrontReserved=${fmt(happyLogs[0]?.upfrontReservedWei ?? 0n)} PHRS, remaining=${fmt(happyLogs[0]?.remainingAllowanceWei ?? 0n)} PHRS

SponsorRegistry locked balance before: 999.960664092 PHRS
SponsorRegistry locked balance after:  ${fmt(999960603565000000000n)} PHRS

Conclusion:
  A valid sponsored transaction was included and succeeded. The sender's balance
  did not change. FaucetSponsor paid the gas, and the original sender is preserved
  in the from field.
`,
  { mode: 0o644 }
);

await writeFile(
  path.join(ROOT, 'rejected-transaction.txt'),
  `Pharos Atlantic Testnet — intentionally rejected sponsored request
===================================================================

Network:            Pharos Atlantic Testnet
Chain ID:           688689
Explorer:           https://atlantic.pharosscan.xyz

Requested transaction:
  Type:             0x53 (native sponsored transaction)
  Sender:           ${A}  (Account A)
  Payer:            ${FAUCET}  (FaucetSponsor)
  To:               ${FAUCET}  (FaucetSponsor)
  Function:         currentPeriod()
  Nonce:            3
  Gas limit:        12,000,000
  Max fee:          1 gwei
  Upfront reserve:  0.012 PHRS  (12,000,000 × 1 gwei)
  Reason:           remaining FaucetSponsor allowance was 0.00840668 PHRS,
                    so 0.012 PHRS exceeds the remaining daily allowance.
                    It also exceeds the 0.01 PHRS daily cap.

Result:
  Request rejected by sponsor:  YES — FaucetSponsor.willPay declined
  Included on-chain:            YES — the transaction was included with status 0x0
  Transaction hash:             ${REJECT}
  Explorer URL:                 ${txLine(REJECT)}
  Block:                        ${block(receipts[REJECT])}
  Status:                       ${status(receipts[REJECT])}
  Transaction type:             0x53 (sponsored)
  Gas used:                     ${quantity(receipts[REJECT].gasUsed).toLocaleString('en-US')}
  Gas price:                    ${Number(quantity(receipts[REJECT].effectiveGasPrice)) / 1e9} gwei
  Transaction fee:              ${fmt(feeWei(receipts[REJECT]))} PHRS
  Fee bearer:                   SENDER (Account A) — the sponsor did not pay
  Sponsor approval logs:        NONE (empty receipt logs; no QuotaReserved event)

Sender balance before:  ${fmt(69979000000000000n)} PHRS
Sender balance after:   ${fmt(balances.A)} PHRS
Sender delta:           -${fmt(69979000000000000n - balances.A)} PHRS

FaucetSponsor allowance before: ${fmt(8406680000000000n)} PHRS
FaucetSponsor allowance after:  ${fmt(allowanceWei)} PHRS
Allowance delta:                0 PHRS (no quota consumed by the decline)

SponsorRegistry locked balance before: 999.960559773 PHRS
SponsorRegistry locked balance after:  ${fmt(registryLockedWei)} PHRS
Registry delta:                         ${registryLockedWei === 999960559773000000000n ? '0 PHRS' : 'changed'}

Why this is a sponsor rejection, not an application-level revert:
  - The target call (currentPeriod()) succeeded in the earlier sponsored
    transaction, so it is a known-good call.
  - The failed receipt contains no QuotaReserved / sponsor log, meaning the
    sponsor did not approve and reserve quota.
  - FaucetSponsor allowance is unchanged before and after.
  - The sender paid the gas; the sponsor did not.
  An application-level revert would instead show status 0x0 AFTER a successful
  willPay approval, with a QuotaReserved log and a reduced allowance.

Preview note:
  Calling willPay via eth_call without a gas price returns true because
  tx.gasprice defaults to 0 inside eth_call. With gasPrice = 1 gwei, the same
  call correctly returns false for gasLimit 12,000,000 (0.012 PHRS reserve).

Earlier attempt (not counted as the rejection):
  Hash: ${ATTEMPT1}
  Status: ${status(receipts[ATTEMPT1])} — approved and sponsored, so it did NOT reject.
  Gas limit: 1,500,000; reserve actually used: ${fmt(attempt1Logs[0]?.upfrontReservedWei ?? 0n)} PHRS.
  The starter kit sized this from eth_gasPrice (10 gwei), but the effective
  base fee was 1 gwei, so 1.5M × 1 gwei stayed below the allowance.
  This attempt is recorded for transparency only.
`,
  { mode: 0o644 }
);

await writeFile(
  path.join(ROOT, 'balance-after.txt'),
  `Balance AFTER sponsored transactions
====================================

Captured at block: ${blockNumber}
Network:           Pharos Atlantic Testnet (chain ID 688689)

Account A: ${A}
  balance_wei:  ${balances.A}
  balance_PHRS: ${fmt(balances.A)}

Account B: ${B}
  balance_wei:  ${balances.B}
  balance_PHRS: ${fmt(balances.B)}

Account C: ${C}
  balance_wei:  ${balances.C}
  balance_PHRS: ${fmt(balances.C)}

Account A summary:
  before:       0.069979 PHRS
  after:        ${fmt(balances.A)} PHRS
  difference:  -${fmt(69979000000000000n - balances.A)} PHRS
  explanation: The two approved sponsored transactions cost Account A nothing.
               The included failed request (sponsor decline) cost Account A
               ${fmt(feeWei(receipts[REJECT]))} PHRS, paid by the sender.

FaucetSponsor allowance for Account A:
  remaining_wei:  ${allowanceWei}
  remaining_PHRS: ${fmt(allowanceWei)}
  period_id:      ${periodId}

FaucetSponsor locked balance in SponsorRegistry:
  locked_wei:  ${registryLockedWei}
  locked_PHRS: ${fmt(registryLockedWei)}
`,
  { mode: 0o644 }
);

console.log(
  JSON.stringify(
    {
      block: blockNumber.toString(),
      balances: Object.fromEntries(Object.entries(balances).map(([k, v]) => [k, fmt(v)])),
      allowance: fmt(allowanceWei),
      periodId: periodId.toString(),
      registryLocked: fmt(registryLockedWei),
      happyFee: fmt(feeWei(receipts[HAPPY])),
      rejectFee: fmt(feeWei(receipts[REJECT])),
      rejectLogs: rejectLogs.length,
    },
    null,
    2
  )
);

rpc.destroy();
