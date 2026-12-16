# Protocol notes: Pharos type `0x53` sponsorship

This document records the protocol surface Runway implements, the parts the
public docs omit, and how each claim was verified. Sources, in priority order:

1. The deployed Atlantic contracts in [`../reference/`](../reference/) and live
   receipts in [`../evidence/`](../evidence/).
2. The official `pharos-sponsored-tx` starter-kit skill and challenge katas
   (copied under [`../warmup/kit/`](../warmup/kit/)).
3. `docs.pharos.xyz` for network parameters, RPC, and the canonical contract
   addresses.

The public docs describe Atlantic, the gas model, and the canonical contracts,
but they do **not** document transaction type `0x53`, `PaymentContext`, or the
`willPay` hook. Runway fills that gap with a verified encoder and the deployed
policy contract.

---

## 1. The `0x53` envelope

A sponsored transaction is a typed envelope: the type byte `0x53` followed by
14 RLP fields.

| # | Field | Encoding | Notes |
|---|---|---|---|
| 0 | `chainId` | uint | `688689` on Atlantic |
| 1 | `nonce` | uint | Sender nonce |
| 2 | `maxPriorityFeePerGas` | uint | Tip; Runway defaults to `0` |
| 3 | `maxFeePerGas` | uint | Must cover base fee + tip |
| 4 | `gasLimit` | uint | Quota reserve is based on this, not `gasUsed` |
| 5 | `to` | 20-byte address | Target contract |
| 6 | `value` | uint | Must be `0` for `ChallengeSponsor` |
| 7 | `data` | bytes | Calldata, including the 4-byte selector |
| 8 | `accessList` | list | Empty in Runway |
| 9 | `payer` | 20-byte address | Sponsor contract |
| 10 | `payerData` | bytes | Opaque, sponsor-specific; signed by the sender |
| 11 | `yParity` | uint | `0` or `1` |
| 12 | `r` | uint | Signature scalar |
| 13 | `s` | uint | Signature scalar |

Canonical integer encoding matters: zero is the empty string, and non-zero
integers are minimal big-endian byte strings with no leading zero bytes. The
implementation is in [`../src/sponsored-tx.mjs`](../src/sponsored-tx.mjs).

### Signing digest

Only the sender signs. The digest is:

```
keccak256( 0x53 || rlp([chainId, nonce, maxPriorityFeePerGas, maxFeePerGas,
                        gasLimit, to, value, data, accessList, payer, payerData]) )
```

The signature fields are appended after signing. Because `payer` and
`payerData` are inside the digest, a relayer cannot redirect the sponsorship or
rewrite `payerData` without invalidating the sender's signature.

Runway's codec signs and then decodes the envelope, recovering the sender and
recomputing the hash. `npm run selfcheck` runs that round-trip 256 times.

---

## 2. `PaymentContext`

Before the target call, the node invokes the payer:

```solidity
struct Call {
    address to;
    uint256 value;
    bytes data;
}

struct PaymentContext {
    uint256 chainId;
    address sender;
    uint64 nonce;
    uint64 gasLimit;
    uint256 maxFeePerGas;
    uint256 effectivePriorityFeePerGas;
    Call[] calls;
    bytes payerData;
}

function willPay(PaymentContext calldata ctx) external returns (bool);
```

| # | Field | Notes |
|---|---|---|
| 0 | `chainId` | Must equal `block.chainid` |
| 1 | `sender` | Recovered signer; `willPay` is called with `msg.sender == sender` |
| 2 | `nonce` | Envelope nonce |
| 3 | `gasLimit` | Envelope gas limit |
| 4 | `maxFeePerGas` | Envelope max fee, **not** `tx.gasprice` |
| 5 | `effectivePriorityFeePerGas` | `min(tip, maxFeePerGas - baseFeePerGas)`, floored at `0` |
| 6 | `calls` | One `(to, value, data)` tuple for this transaction type |
| 7 | `payerData` | Envelope bytes, unchanged |

Two traps:

- **Field order differs from the envelope.** The envelope is
  `nonce, tip, maxFee, gasLimit`; the context is
  `nonce, gasLimit, maxFee, effectivePriorityFee`.
  Encoding the envelope order into the context produces a plausible-looking but
  wrong call.
- **`maxFeePerGas` is the context fee.** A sponsor that prices the reservation
  from `ctx.maxFeePerGas` ignores `tx.gasprice`. When previewing with
  `eth_call`, Runway also sets `gasPrice` so sponsors that read the legacy field
  see a consistent value.

Selectors observed on Atlantic:

| Function | Selector |
|---|---|
| `willPay(...)` | `0x1e0cf379` |
| `checkPayment(...)` | `0xba6e0dc6` |
| `run(uint256)` on `ReferenceApp` | `0xa444f5e9` |

---

## 3. Execution semantics

1. The node validates and recovers the sender from the `0x53` envelope.
2. Pre-inclusion checks (chain, nonce, gas price cap, sponsor registration,
   balance/lock) happen before a transaction enters a block. A rejection here
   creates no receipt and consumes no nonce. It is **not** a sponsor decline.
3. If included, the node builds `PaymentContext` and calls `willPay` as the
   recovered sender.
4. `willPay` returns `true`: its writes persist. For `ChallengeSponsor`, this
   debits `remainingBudgetWei[sender]` by `gasLimit * maxFeePerGas` and emits
   `QuotaReserved`. The target call then executes.
5. `willPay` returns `false`, reverts, or runs out of gas: the sponsorship frame
   rolls back (no quota write, no `QuotaReserved`), the target is not sponsored,
   and the transaction is included with `status 0x0`. The sender pays gas.
6. If the target reverts after approval, the approval writes **persist**. The
   transaction is included with `status 0x0`, the sponsor pays gas, and the
   quota stays spent. This is the case preflight must catch.

The contract comment states the asymmetry directly: “Approved writes persist
even if the target reverts.”

### `ChallengeSponsor` decision enum

| Index | Decision | Meaning |
|---|---|---|
| 0 | `Approved` | All checks pass and budget covers the reserve |
| 1 | `Paused` | Sponsor paused |
| 2 | `WrongChain` | `ctx.chainId != block.chainid` |
| 3 | `SenderMismatch` | Direct-caller identity mismatch (checked in `willPay`) |
| 4 | `NotSingleCall` | `ctx.calls.length != 1` |
| 5 | `WrongTarget` | `c.to != allowedTarget` |
| 6 | `NonZeroValue` | `c.value != 0` |
| 7 | `WrongSelector` | First four calldata bytes differ |
| 8 | `GasLimitTooHigh` | `ctx.gasLimit > 300,000` |
| 9 | `InsufficientBudget` | Budget is zero or below the reserve |

`checkPayment` is a read-only preview. It cannot detect a direct-caller identity
mismatch, so Runway also calls the binding `willPay` with `from = sender` and
blocks if the two disagree.

---

## 4. Quota accounting

For `ChallengeSponsor`:

```
reserveWei = gasLimit * maxFeePerGas
remainingBudgetWei[sender] -= reserveWei
```

The debit happens inside `willPay`, before the target executes. The contract has
no post-execution settlement or refund hook. In the control receipt:

```
gasLimit             53,477
maxFeePerGas         1 gwei
reserve              53,477 gwei = 0.000053477 PHRS
gasUsed              34,266
effectiveGasPrice    1 gwei
actual fee           34,266 gwei = 0.000034266 PHRS
observed quota delta 53,477 gwei
```

The account was debited the full reservation, not the lower actual fee.
Overpricing `maxFeePerGas` therefore wastes quota even when the transaction
succeeds. At `150,000` gas, `1 gwei` costs `0.00015 PHRS` of quota per call and
`10 gwei` costs `0.0015 PHRS` — a 10× difference for the same execution.

The sender's balance is only charged the actual fee, and only when the sponsor
declines (or for ordinary self-paid transactions). The upfront worst case is a
balance requirement, not a charge.

### Fee attribution

| Path | `willPay` | Receipt status | `QuotaReserved` | Quota delta | Sender balance delta | Fee bearer |
|---|---|---|---|---|---|---|
| Sponsored success | `true` | `1` | yes | `gasLimit * maxFee` | `0` | Sponsor |
| Approved app revert | `true` | `0` | yes | `gasLimit * maxFee` | `0` | Sponsor |
| Sponsor decline | `false` / revert | `0` | no (rolled back) | `0` | `-(gasUsed * effectiveGasPrice)` | Sender |
| Pre-inclusion reject | not run | no receipt | no | `0` | `0` | Nobody |
| Self-paid success/revert | not run | `1` / `0` | no | `0` | `-(gasUsed * effectiveGasPrice)` | Sender |

Runway's classifier uses three independent signals — receipt logs, sender balance
deltas from before/after snapshots, and quota snapshots — because the public RPC
does not expose `debug_traceTransaction`.

---

## 5. Observability

Relevant logs:

| Event | Emitted by | Meaning |
|---|---|---|
| `QuotaReserved(address,uint64,uint256,uint256)` | `ChallengeSponsor` | Approval; reserve and remaining quota |
| `PolicySponsored(address,address,uint256,uint256)` | reference policy sponsor | Approval under a generic policy |
| `FaucetQuota(...)` | `FaucetSponsor` | Per-period faucet reservation |
| `TargetedSponsored(...)` | `TargetedSponsor` | Allowlisted target sponsorship |

A declined transaction emits none of the quota events because the sponsorship
frame rolled back. That absence, combined with a negative sender balance delta
equal to the actual fee, identifies a decline without tracing.

---

## 6. What the public docs omit

The `llms-full.txt` corpus and the Atlantic pages cover the network, gas model,
canonical addresses, RPC, and JSON-RPC endpoints. They do not contain `0x53`,
`PaymentContext`, `willPay`, `payerData`, or the quota reservation formula.
Runway therefore treats the starter kit and the deployed contracts as the
protocol reference, and verifies every operational claim against live receipts.
