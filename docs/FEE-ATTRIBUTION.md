# Fee attribution: who pays for a Pharos `0x53` transaction?

A sponsored transaction has two independent questions:

1. **Did the sponsor approve at execution time?**
2. **Did the target call succeed?**

The receipt's `status` answers only the second one. Fee attribution needs both,
plus the quota logs. This write-up derives the rules from the deployed
`ChallengeSponsor`, then checks them against four Atlantic receipts.

---

## 1. The two ledgers

A `0x53` transaction touches two different ledgers:

| Ledger | What moves | When |
|---|---|---|
| Native balance | `gasUsed * effectiveGasPrice` | Always, from whoever is liable for the fee |
| Sponsor quota | `gasLimit * maxFeePerGas` | Only when `willPay` returns `true` |

They are not the same number, and they are not reconciled by the sponsor
contract. `ChallengeSponsor.willPay` does:

```solidity
uint256 remaining = availableWei - reserveWei;   // reserveWei = gasLimit * maxFeePerGas
remainingBudgetWei[msg.sender] = remaining;
emit QuotaReserved(msg.sender, ctx.nonce, reserveWei, remaining);
return true;
```

There is no post-execution callback, no refund entry point, and no adjustment to
`remainingBudgetWei` after the target runs. The quota debit is permanent, even
when the actual fee is lower. The native fee is charged separately by the
protocol at `gasUsed * effectiveGasPrice`.

That gives four outcomes.

---

## 2. Decision tree

```
0x53 envelope
   |
   +-- rejected before inclusion (bad chain/nonce/gas price/registration)
   |      -> no receipt, no nonce, no fee, not a decline
   |
   +-- included
          |
          +-- willPay == true (approved)
          |      |
          |      +-- target succeeds -> status 1, SPONSOR pays, quota -= reserve
          |      |
          |      +-- target reverts  -> status 0, SPONSOR pays, quota -= reserve
          |
          +-- willPay == false / revert / OOG (declined)
                 -> status 0, SENDER pays, quota unchanged, no QuotaReserved
```

The asymmetry is deliberate: approved writes persist even if the target reverts,
while a decline rolls the sponsorship frame back. A failed receipt is therefore
ambiguous on its own.

---

## 3. Observed on Atlantic

| Case | Status | `willPay` | `QuotaReserved` | Sponsor quota delta | Sender balance delta | Fee bearer |
|---|---|---|---|---|---|---|
| B control `run(1)` | `1` | `true` | yes | `53,477 gwei` | `0` | Sponsor |
| A app revert `run(0)` | `0` | `true` | yes | `150,000 gwei` | `0` | Sponsor |
| A gas-cap decline | `0` | `false` | no | `0` | `-28,318 gwei` | Sender A |
| C spoof decline | `0` | `false` | no | `0` | `-29,120 gwei` | Sender C |

Cross-check: `SponsorRegistry.lockedBalanceOf(ChallengeSponsor)` fell by
`68,499 gwei` across the suite. That is exactly the sum of the two actual fees
paid by the sponsor:

```
B control:      34,266 gwei
A app revert:   34,233 gwei
                -----------
total:          68,499 gwei = 0.000068499 PHRS
```

The two declines changed neither the registry balance nor either account's
quota. The sponsor paid for exactly the two approved transactions, at actual
usage. The accounts were debited at the reserved amount:

```
B quota debit:  53,477 gwei
B actual fee:   34,266 gwei
unused reserve: 19,211 gwei (35.9% of the debit)
```

That unused `19,211 gwei` is not credited back to B's `remainingBudgetWei`.
This is why `maxFeePerGas` must be sized to the base fee, not the gas-price
oracle.

---

## 4. The `eth_gasPrice` trap

At suite time Atlantic reported:

```
baseFeePerGas  1 gwei
eth_gasPrice   10 gwei
```

The starter kit's gas sizer uses `eth_gasPrice`. With `gasLimit = 150,000`:

| Source | `maxFeePerGas` | Reserve per call | Calls from `0.02 PHRS` |
|---|---|---|---|
| Block base fee | `1 gwei` | `0.00015 PHRS` | **133** |
| `eth_gasPrice` | `10 gwei` | `0.0015 PHRS` | **13** |

Both transactions pay the same actual fee if the base fee stays at `1 gwei`
(with a zero tip), but the `10 gwei` version consumes **10× the quota**. For a
sponsored user with a fixed budget, that is the difference between 133 attempts
and 13.

Runway therefore defaults `maxFeePerGas` to the current base fee plus the
configured tip, warns when `eth_gasPrice` is more than 2× the base fee, and
prints the remaining full-call runway.

---

## 5. The preview trap

`ChallengeSponsor` reads `ctx.maxFeePerGas`, not `tx.gasprice`. A preview that
builds `PaymentContext` with `maxFeePerGas = 0` gets a misleading approval: the
reserve is zero, so the budget check passes. The warmup hit exactly this false
preview before the context fee was wired correctly.

Runway avoids it by rebuilding the full eight-field context with the same
`maxFeePerGas` it will sign, and by setting `eth_call.gasPrice` as well for
generic sponsors that read the legacy field.

`checkPayment` is only a preview. It cannot see a direct-caller identity
mismatch; `willPay` performs `ctx.sender != msg.sender -> false`. Runway calls
both with `from = sender` and blocks when they disagree.

---

## 6. Decline cost and sender balance

A decline is not free for the sender. The sender must be able to cover the
transaction's maximum balance requirement, and pays actual usage:

```
balance requirement = gasLimit * maxFeePerGas
actual charge       = gasUsed * effectiveGasPrice
```

For A's gas-cap decline:

```
requirement: 400,000 * 1 gwei = 0.0004 PHRS
actual:      28,318 * 1 gwei  = 0.000028318 PHRS
```

Runway checks the sender's balance against the requirement before signing, so a
decline does not fail for lack of funds. It also reports the actual expected
decline cost.

---

## 7. Practical rules

For sponsors:

1. **Price the reservation, not just the fee.** Budget consumption is
   `gasLimit * maxFeePerGas`. Cap both.
2. **Do not treat `status 0` as a decline.** Require a quota log or a sender
   balance delta before assigning blame.
3. **Treat approved reverts as spend.** An allowlisted target can still revert;
   the sponsor pays and the quota is consumed. Preflight the target call.
4. **Bound griefing.** A granted account can consume quota by requesting a high
   gas limit and reverting. Per-account caps, allowlists, and pause/revoke are
   the levers.
5. **Key on `ctx.sender` and `msg.sender`.** Never on `payerData`.

For users and tooling:

1. **Size `maxFeePerGas` from the base fee.** Use the oracle only as a ceiling,
   and show the quota cost.
2. **Simulate the target before signing.** An approved revert is the most
   expensive failure because it spends quota and pays the sponsor's fee.
3. **Distinguish rejection from decline.** A pre-inclusion RPC error uses no
   nonce and costs nothing. A decline is included, costs the sender gas, and
   leaves quota untouched.
4. **Verify the receipt, not the submission.** Attribution comes from logs,
   sender deltas, and quota snapshots.

---

## 8. Reproduce it

```bash
npm run verify
node bin/runway.mjs inspect 0x93010a8545239c54d6c3f50e8285dc66e0a93796ac9be6ae221b6d9bdbab3bca
node bin/runway.mjs inspect 0x59d2581a7160416f3d78a24f4607cec7053c6ed5ab202871914772ed34240458
node bin/runway.mjs inspect 0x824ae05428458cfe1ae0dfe2a6f2088e03ca5a0d46913369a531fc415c121f16
node bin/runway.mjs inspect 0xf7198a171db791e3621cd974ae45cf5d106d8fb13d575f3e20a1f82b0ce543d7
```

The full per-case receipts and snapshots are in
[`../evidence/`](../evidence/) and summarized in
[`EVIDENCE.md`](EVIDENCE.md).
