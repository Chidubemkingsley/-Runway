# Submission notes

Copy-paste material for the Pharos developer challenge form:
<https://forms.gle/MZh3wVj4VYKg8qb36>

Campaign window: **2026-12-07 to 2026-12-17**.

---

## Repository

<https://github.com/Chidubemkingsley/-Runway>

## Project name

**Runway — sponsored-transaction preflight and fee attribution for Pharos**

## Track

Primary: **Track 2 — preflight guard, diagnostics, and sponsor/quota monitoring.**
Includes Track 3-style durable elements: append-only journal, re-verifiable
evidence, and a monitor that can be scheduled.

## Short description

Runway is a Node.js toolkit for Pharos Atlantic type `0x53` sponsored
transactions. It rebuilds the exact 8-field `PaymentContext`, previews the
sponsor's binding `willPay` decision, prices the upfront quota reservation,
simulates the target call, and classifies the receipt by who actually paid.

The project addresses a gap in the public docs: `0x53`, `PaymentContext`, and
`willPay` are not documented on `docs.pharos.xyz`. Runway derives the encoder
from the official starter kit, verifies it against deployed contracts and live
receipts, and turns the ambiguous `status 0x0` into one of:

- `SPONSORED_SUCCESS`
- `APP_REVERT_SPONSOR_PAID`
- `SPONSOR_DECLINED_SENDER_PAID`
- `SELF_PAID_SUCCESS` / `SELF_PAID_REVERT`
- `INCLUDED_FAILED_UNATTRIBUTED`

Key result: `ChallengeSponsor` debits quota by `gasLimit * maxFeePerGas`, while
the sponsor's native balance is charged `gasUsed * effectiveGasPrice`. There is
no reconciliation hook, so overpricing gas permanently consumes quota. The
observed control transaction reserved `53,477 gwei` but cost `34,266 gwei`;
`eth_gasPrice` was `10 gwei` while the base fee was `1 gwei`, a 10× quota
difference.

## What was built

- `0x53` RLP encoder/decoder/signer with 256-iteration round-trip self-check.
- Exact `PaymentContext` builder, including `effectivePriorityFeePerGas` and the
  envelope-vs-context field-order trap.
- Sponsor preview: `checkPayment` plus binding `willPay` with `from = sender`.
- Target simulation, plain and sponsored, to catch approved reverts.
- Quota math: reserve, remaining budget, full-call runway, decline worst case.
- Receipt classifier using logs, sender deltas, and quota snapshots (the public
  RPC rejects `debug_traceTransaction`).
- Boundary suite with preview, no-spend re-verify, and broadcast modes.
- DNS/DoH/pinned-IP RPC fallback, retries, and throttling for the public RPC.
- Secret scanner for commit hygiene.
- 20 offline tests.

## On-chain evidence

| Case | Account | Transaction | Result |
|---|---|---|---|
| Clean control `run(1)` | B | `0x93010a8545239c54d6c3f50e8285dc66e0a93796ac9be6ae221b6d9bdbab3bca` | Success, sponsor paid, quota `0.000053477` |
| Approved app revert `run(0)` | A | `0x59d2581a7160416f3d78a24f4607cec7053c6ed5ab202871914772ed34240458` | Failed, sponsor paid, quota `0.00015` |
| Gas-cap decline (`400,000` gas) | A | `0x824ae05428458cfe1ae0dfe2a6f2088e03ca5a0d46913369a531fc415c121f16` | Failed, sender paid `0.000028318`, quota unchanged |
| Zero-quota spoof (`payerData = A`) | C | `0xf7198a171db791e3621cd974ae45cf5d106d8fb13d575f3e20a1f82b0ce543d7` | Failed, sender paid `0.00002912`, A/B quota unchanged |

Explorer: <https://atlantic.pharosscan.xyz>

All four cases use `ChallengeSponsor` at
`0xfa219F1493D5ee63cEbC266327E40F0A299D431B`, which holds the assigned A/B/C
per-account quotas (`0.02 / 0.01 / 0`). The guide’s resources table labels
`TargetedSponsor` at `0x78e4F60a08118F57b63f063bAC296cC38a4adA66` as the “core
challenge sponsor”; on-chain that is the shared base-round pool. The B control
and boundary cases are on the per-account quota contract.

Initial and final snapshots, full receipts, preflight logs, and the invariant
report are in `evidence/`. Summary: `docs/EVIDENCE.md`. Fee model:
`docs/FEE-ATTRIBUTION.md`. Protocol notes: `docs/PROTOCOL.md`.

The registry cross-check is exact: `SponsorRegistry.lockedBalanceOf` fell by
`0.000068499 PHRS`, equal to the two actual sponsor-paid fees
(`34,266 + 34,233 gwei`).

## Warmup

Completed 8/8 on 2026-12-12 under `warmup/`:

- Successful FaucetSponsor tx:
  `0xb481626fa015b98ea6767cb83c48b3d9d4f032ef41a34c8fd33a024979566f67`
- Intentional sponsor decline:
  `0x3422fc97cbdd9649b0d5e53956952d5fdcbce10f4aa645e320cf07d550427497`

The decline was included with status `0x0`, emitted no `QuotaReserved`, left the
FaucetSponsor allowance unchanged, and charged Account A `0.00003107 PHRS`.
That result motivated Runway.

## Verification commands

```bash
git clone https://github.com/Chidubemkingsley/-Runway.git
cd ./-Runway
npm ci
npm test
npm run selfcheck
npm run verify          # re-fetches all four receipts; no keys needed
npm run scan:secrets
```

`npm run verify` prints `matchesSaved=true` per case and exits non-zero on any
drift. It never broadcasts. `npm run verify:broadcast` sends missing cases and
requires keys.

## Limitations

- Atlantic testnet only; not audited for mainnet assets.
- Public RPC has no `debug_traceTransaction`; attribution relies on receipt logs,
  balance deltas, and quota snapshots.
- Preflight reflects `latest`; state can change before inclusion.
- Public docs omit the `0x53` surface, so the starter kit and deployed contracts
  are the protocol reference.

## Disclosure

AI assistance was used to build and document the project. All on-chain claims
are backed by the receipts in `evidence/`.
