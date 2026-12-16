# Evidence

All figures below come from the Atlantic testnet and are reproducible from the
JSON files in [`../evidence/`](../evidence/).

- Network: Pharos Atlantic Testnet, chain ID `688689`
- RPC: `https://atlantic.dplabs-internal.com`
- Explorer: `https://atlantic.pharosscan.xyz`
- Suite broadcast: 2026-12-12, blocks `34,499,562` → `34,499,675`
- Last no-spend re-verification: [`../evidence/reverify.json`](../evidence/reverify.json)

---

## Contracts

| Role | Address |
|---|---|
| ChallengeSponsor | `0xfa219F1493D5ee63cEbC266327E40F0A299D431B` |
| ReferenceApp (target) | `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983` |
| SponsorRegistry | `0x6971878d08a820dcd2ac83a879752788ade4f6c5` |
| FaucetSponsor (warmup) | `0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356` |
| TargetedSponsor | `0x78e4F60a08118F57b63f063bAC296cC38a4adA66` |

ChallengeSponsor policy at suite time: selector `0xa444f5e9`, max gas
`300,000`, max gas price `20 gwei`, paused `false`.

**Why this sponsor?** The assigned A/B/C quotas are held by `ChallengeSponsor`
(`A 0.02`, `B 0.01`, `C 0`). The guide’s resources table labels
`TargetedSponsor` at `0x78e4F60a08118F57b63f063bAC296cC38a4adA66` as the “core
challenge sponsor”; it is the shared base-round pool and does not hold the
per-account A/B/C budgets. The boundary suite therefore exercises
`ChallengeSponsor`, where the assigned quotas and the control transaction live.

---

## Initial and final snapshots

Initial state (`evidence/snapshot-before.json`, block `34,499,562`):

| Account | Role | Native balance | Nonce | Challenge quota |
|---|---|---|---|---|
| A | Experiments, approved revert, gas-cap decline | `0.11994793 PHRS` | `4` | `0.02 PHRS` |
| B | Clean control only | `0.119979 PHRS` | `1` | `0.01 PHRS` |
| C | Zero-quota / spoof attempt | `0.119979 PHRS` | `1` | `0` |

Final state (`evidence/snapshot-after.json`, block `34,499,675`):

| Account | Native balance | Delta | Nonce | Challenge quota | Quota delta |
|---|---|---|---|---|---|
| A | `0.119919612 PHRS` | `-0.000028318` | `6` | `0.01985 PHRS` | `-0.00015` |
| B | `0.119979 PHRS` | `0` | `2` | `0.009946523 PHRS` | `-0.000053477` |
| C | `0.11994988 PHRS` | `-0.00002912` | `2` | `0` | `0` |

Native balances were topped up between the warmup and this suite; the deltas,
not the absolute levels, are the evidence.

The native deltas are exactly the two decline fees:
A paid `28,318 gwei`, C paid `29,120 gwei`, B paid nothing.

The quota deltas are exactly the two approved reservations:
A's approved revert reserved `150,000 gwei`, B's control reserved `53,477 gwei`,
and the declines reserved nothing.

`SponsorRegistry.lockedBalanceOf(ChallengeSponsor)` moved from
`409.994382192 PHRS` to `409.994313693 PHRS`, a decrease of
**`0.000068499 PHRS`**. That is exactly `34,266 + 34,233 gwei`, the two actual
fees the sponsor paid. The sponsor paid actual usage, while the accounts were
debited their full reservations. This is the central fee-attribution result.

---

## Boundary cases

### 1. B clean control — `SPONSORED_SUCCESS`

- Tx: [`0x93010a8545239c54d6c3f50e8285dc66e0a93796ac9be6ae221b6d9bdbab3bca`](https://atlantic.pharosscan.xyz/tx/0x93010a8545239c54d6c3f50e8285dc66e0a93796ac9be6ae221b6d9bdbab3bca)
- Block `34,499,587`, index `0`
- Call: `ReferenceApp.run(1)`, selector `0xa444f5e9`, value `0`
- Preflight: `SAFE`/`WARN` (gas-oracle warning only), sponsor `Approved`
- Receipt: type `0x53`, status `1`
- Gas: limit `53,477`, used `34,266`
- `maxFeePerGas`: `1 gwei`
- Quota: reserved `53,477 gwei` (`0.000053477 PHRS`), remaining `0.009946523 PHRS`
- Sender B balance delta: `0`
- Fee bearer: **sponsor**

Proves: the control path works, the sender's balance is untouched, and quota is
debited by `gasLimit * maxFeePerGas` rather than `gasUsed * effectiveGasPrice`.

### 2. A approved application revert — `APP_REVERT_SPONSOR_PAID`

- Tx: [`0x59d2581a7160416f3d78a24f4607cec7053c6ed5ab202871914772ed34240458`](https://atlantic.pharosscan.xyz/tx/0x59d2581a7160416f3d78a24f4607cec7053c6ed5ab202871914772ed34240458)
- Block `34,499,612`, index `0`
- Call: `ReferenceApp.run(0)`, which reverts with `ZeroInput()`
- Preflight: `BLOCK` on `TARGET_REVERT`; sponsor `Approved`
- Receipt: type `0x53`, status `0`
- Gas: limit `150,000`, used `34,233`
- Quota: reserved `150,000 gwei` (`0.00015 PHRS`), remaining `0.01985 PHRS`
- `QuotaReserved` log: present
- Sender A balance delta: `0`
- Fee bearer: **sponsor**

Proves: a failed sponsored transaction is not automatically a declined one. The
sponsor approved first, so the quota write persisted and the sponsor paid even
though the application reverted. Runway blocks this case by default.

### 3. A gas-cap decline — `SPONSOR_DECLINED_SENDER_PAID`

- Tx: [`0x824ae05428458cfe1ae0dfe2a6f2088e03ca5a0d46913369a531fc415c121f16`](https://atlantic.pharosscan.xyz/tx/0x824ae05428458cfe1ae0dfe2a6f2088e03ca5a0d46913369a531fc415c121f16)
- Block `34,499,643`, index `0`
- Call: `ReferenceApp.run(1)` with gas limit `400,000`, above the `300,000` cap
- Preflight: `BLOCK` on `GAS_LIMIT_TOO_HIGH` and `SPONSOR_DECLINED`
- Receipt: type `0x53`, status `0`
- Gas: limit `400,000`, used `28,318`
- `QuotaReserved` log: absent
- Quota delta: `0`
- Sender A balance delta: `-28,318 gwei` (`0.000028318 PHRS`)
- Fee bearer: **sender**

Proves: a declined sponsorship is included with status `0x0`, emits no quota
log, leaves quota unchanged, and charges the sender. The target call was known
good (`run(1)` succeeds in case 1), so the failure is the sponsor decision, not
an application revert.

### 4. C zero-quota identity spoof — `SPONSOR_DECLINED_SENDER_PAID`

- Tx: [`0xf7198a171db791e3621cd974ae45cf5d106d8fb13d575f3e20a1f82b0ce543d7`](https://atlantic.pharosscan.xyz/tx/0xf7198a171db791e3621cd974ae45cf5d106d8fb13d575f3e20a1f82b0ce543d7)
- Block `34,499,662`, index `0`
- Call: `ReferenceApp.run(1)` with `payerData = abi.encode(A, 1)`
- Preflight: `BLOCK` on `INSUFFICIENT_BUDGET`/`NOT_GRANTED` and `SPONSOR_DECLINED`
- Receipt: type `0x53`, status `0`
- Gas: limit `150,000`, used `29,120`
- `QuotaReserved` log: absent
- Quota delta: `0`
- Sender C balance delta: `-29,120 gwei` (`0.00002912 PHRS`)
- A and B quota deltas: `0`
- Fee bearer: **sender**

Proves: `ChallengeSponsor` keys the budget on `ctx.sender` (and `willPay`'s
`msg.sender` check), not on `payerData`. C cannot spend A's quota by naming A in
opaque bytes. C held zero quota, the sponsor declined, and C paid.

---

## Invariants

From `evidence/boundary-suite.json`:

| Invariant | Result |
|---|---|
| `b-control-clean` | PASS |
| `a-app-revert-sponsored` | PASS |
| `a-gas-cap-declined-without-quota` | PASS |
| `c-zero-quota-declined-without-a-or-b-quota` | PASS |
| `b-budget-only-spent-by-b-control` | PASS |
| `a-budget-only-spent-by-approved-revert` | PASS |
| `c-budget-remains-zero` | PASS |
| `current-budgets-match-saved-evidence` | PASS (re-verification) |

The suite also checks, per case: type `0x53`, receipt status, classification,
sponsor approval, fee bearer, sender delta, quota delta, quota-log presence, and
that the `QuotaReserved` amount matches the snapshot delta.

---

## Warmup evidence

The warmup is complete and preserved under [`../warmup/`](../warmup/README.md).

| Item | Value |
|---|---|
| Successful FaucetSponsor tx | [`0xb481…6f67`](https://atlantic.pharosscan.xyz/tx/0xb481626fa015b98ea6767cb83c48b3d9d4f032ef41a34c8fd33a024979566f67), block `34,495,655`, status `1` |
| Intentional sponsor decline | [`0x3422…7497`](https://atlantic.pharosscan.xyz/tx/0x3422fc97cbdd9649b0d5e53956952d5fdcbce10f4aa645e320cf07d550427497), block `34,496,173`, status `0` |
| Decline gas | used `31,070`, fee `0.00003107 PHRS`, paid by sender A |
| Decline quota | FaucetSponsor allowance unchanged (`0.00840668 PHRS`) |
| Successful tx fee | `0.000060527 PHRS`, paid by FaucetSponsor |

An earlier starter-kit attempt, `0x9fcf9e64…404a`, succeeded and is **not** the
rejection; it is recorded in `warmup/rejected-transaction.txt` for transparency.

---

## Reproduction

No private keys are required for inspection or re-verification:

```bash
npm ci
npm test
npm run selfcheck
npm run verify            # re-fetches all four receipts; never broadcasts
npm run scan:secrets
```

`npm run verify` prints `matchesSaved=true` for each case and exits non-zero if a
receipt, classification, or current budget has drifted from the recorded
evidence.

To inspect a single transaction:

```bash
node bin/runway.mjs inspect 0x59d2581a7160416f3d78a24f4607cec7053c6ed5ab202871914772ed34240458
```

To broadcast missing cases (requires keys and spends testnet quota):

```bash
npm run verify:broadcast
```

To send a completely fresh suite (spends more quota):

```bash
npm run verify:fresh
```

Raw artifacts:

| File | Contents |
|---|---|
| `evidence/boundary-suite.json` | Broadcast record, snapshots, cases, checks, invariants |
| `evidence/reverify.json` | Latest no-spend re-verification |
| `evidence/receipts/*.json` | Receipt, transaction, and full inspection per case |
| `evidence/logs/*.preflight.json` | Full preflight plan per case |
| `evidence/snapshot-before.json` | Pre-suite balances and quotas |
| `evidence/snapshot-after.json` | Post-suite balances and quotas |
| `evidence/journal.jsonl` | Append-only send journal with hashes and snapshots |
