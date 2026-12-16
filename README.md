# Runway

**Preflight, send, and audit Pharos type `0x53` sponsored transactions without burning sponsor quota.**

Runway is a small, dependency-light toolkit built for the Pharos Atlantic Testnet
(chain ID `688689`). It rebuilds the exact 8-field `PaymentContext` the node hands
to a sponsor, previews the sponsor's binding `willPay` decision, prices the upfront
quota reservation, simulates the target call, and then classifies the resulting
receipt by **who actually paid**.

The project was built for the Pharos developer challenge after completing the
official warmup. It focuses on the failure modes the public docs do not explain:

- A sponsored transaction can be **included but revert** (`status 0x0`).
- If the sponsor approved, the **sponsor pays** and its quota is spent.
- If the sponsor declined, the transaction is still included, no quota is spent,
  and the **sender pays**.
- The challenge sponsor reserves `gasLimit * maxFeePerGas` upfront, not
  `gasUsed * effectiveGasPrice`. Overpricing gas silently multiplies quota use.

Runway makes those outcomes predictable before signing.

---

## Verified on Atlantic

Four boundary cases were broadcast and confirmed. All invariants passed.

| Case | Account | Transaction | Status | Sponsor decision | Fee payer | Gas used / limit | Quota delta |
|---|---|---|---|---|---|---|---|
| Clean control (`run(1)`) | B | [`0x9301…3bca`](https://atlantic.pharosscan.xyz/tx/0x93010a8545239c54d6c3f50e8285dc66e0a93796ac9be6ae221b6d9bdbab3bca) | success | Approved | **Sponsor** | 34,266 / 53,477 | `0.000053477` |
| Approved app revert (`run(0)`) | A | [`0x59d2…0458`](https://atlantic.pharosscan.xyz/tx/0x59d2581a7160416f3d78a24f4607cec7053c6ed5ab202871914772ed34240458) | failed | Approved | **Sponsor** | 34,233 / 150,000 | `0.00015` |
| Gas-cap decline (`400,000` gas) | A | [`0x824a…1f16`](https://atlantic.pharosscan.xyz/tx/0x824ae05428458cfe1ae0dfe2a6f2088e03ca5a0d46913369a531fc415c121f16) | failed | Declined (`GasLimitTooHigh`) | **Sender** | 28,318 / 400,000 | `0` |
| Zero-quota identity spoof | C | [`0xf719…43d7`](https://atlantic.pharosscan.xyz/tx/0xf7198a171db791e3621cd974ae45cf5d106d8fb13d575f3e20a1f82b0ce543d7) | failed | Declined (`InsufficientBudget`) | **Sender** | 29,120 / 150,000 | `0` |

The third case was deliberately broadcast with a gas limit above the sponsor's
`300,000` cap. The fourth had Account C encode Account A's address in `payerData`
while holding zero quota. Both were included as failed transactions, and both
charged the sender, not the sponsor. Account A's and B's quotas were unchanged
by the declines.

**Which sponsor holds the quotas?** The assigned A/B/C per-account budgets
(`0.02 / 0.01 / 0`) live in `ChallengeSponsor` at
`0xfa219F1493D5ee63cEbC266327E40F0A299D431B`. The guide’s resources table lists
`0x78e4F60a08118F57b63f063bAC296cC38a4adA66` as the “core challenge sponsor”;
on-chain that is the `TargetedSponsor` shared pool. Runway monitors both, but
the quota-boundary evidence uses the per-account `ChallengeSponsor`, because
that is where the assigned A/B/C quotas are held. The warmup used
`FaucetSponsor` at `0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356`.

Reproduce all of it without spending quota:

```bash
npm ci
npm test                 # 20 offline tests
npm run selfcheck        # 0x53 codec round-trip
npm run verify           # re-inspects the four saved receipts on-chain
npm run scan:secrets
```

`npm run verify` never broadcasts. It re-fetches each receipt, re-runs the
classifier, re-runs a read-only preflight, and checks current budgets against the
recorded end state. It exits non-zero on any drift.

To send missing boundary cases (spends testnet quota):

```bash
npm run verify:broadcast
```

---

## The quota trap

On Atlantic, `eth_gasPrice` returned **10 gwei** while the block base fee was
**1 gwei**. The official starter kit sizes `maxFeePerGas` from `eth_gasPrice`.
That is safe for inclusion, but expensive for sponsorship:

```
reserve = gasLimit * maxFeePerGas
```

`ChallengeSponsor.willPay` debits the sender's `remainingBudgetWei` by the full
reservation at approval time. There is no post-execution reconciliation hook in
the contract. A lower actual fee does **not** restore the difference to the
account's quota. The observed control transaction reserved `53,477 gwei` but paid
only `34,266 gwei`; the account's quota still dropped by the full `53,477 gwei`.

At `150,000` gas:

| `maxFeePerGas` | Reserve per call | Full calls from `0.02 PHRS` |
|---|---|---|
| `1 gwei` (base fee) | `0.00015 PHRS` | **133** |
| `10 gwei` (`eth_gasPrice`) | `0.0015 PHRS` | **13** |

Runway defaults to the current base fee, warns when the oracle is inflated, and
prints the remaining full-call runway before you sign.

---

## What Runway checks

`runway plan` performs a read-only preflight and returns `SAFE`, `WARN`, or
`BLOCK`:

1. **Network** — chain ID matches `688689`; account is activated.
2. **Sponsor state** — paused, registry paused, pending vault exit, registry gas
   price cap.
3. **Policy** — allowed target, allowed selector, zero value, maximum gas limit,
   account grant, remaining budget.
4. **Exact context** — rebuilds `PaymentContext` with chain ID, sender, nonce,
   gas limit, `maxFeePerGas`, priority fee, the single call tuple, and
   `payerData` in consensus order.
5. **Sponsor preview** — calls `checkPayment` when available and the binding
   `willPay` with `from = sender`; disagreement is a blocker.
6. **Target simulation** — runs the plain call and the sponsored call. A target
   revert is a blocker because an approved revert still consumes sponsor quota.
7. **Economics** — computes the upfront reservation, full-call runway, decline
   worst case for the sender, and gas-limit bloat.

`runway send` signs the `0x53` envelope, snapshots balances and quota before and
after, polls the receipt, and classifies it:

| Classification | Meaning |
|---|---|
| `SPONSORED_SUCCESS` | Approved, succeeded, sponsor paid, quota spent |
| `APP_REVERT_SPONSOR_PAID` | Approved, target reverted, sponsor paid, quota spent |
| `SPONSOR_DECLINED_SENDER_PAID` | Declined, included failed, sender paid, no quota spent |
| `SELF_PAID_SUCCESS` / `SELF_PAID_REVERT` | Ordinary non-`0x53` transaction |
| `INCLUDED_FAILED_UNATTRIBUTED` | Insufficient evidence to assign the fee |

A pre-inclusion RPC rejection is reported separately. It is **not** a sponsor
decline and does not consume a nonce.

---

## Quick start

Requirements: Node.js 20+ (tested on `v22.22.0`) and npm.

```bash
git clone https://github.com/Chidubemkingsley/-Runway.git
cd ./-Runway
npm ci

cp .env.example .env
# Fill PRIVATE_KEY_A / PRIVATE_KEY_B / PRIVATE_KEY_C.
# Never commit .env. The repo ignores it.

npm run selfcheck
npm run doctor
npm run verify:preview
```

Read-only inspection needs no key:

```bash
node bin/runway.mjs inspect 0x3422fc97cbdd9649b0d5e53956952d5fdcbce10f4aa645e320cf07d550427497
node bin/runway.mjs accounts
node bin/runway.mjs monitor --sponsor challenge
```

Plan and send:

```bash
# Dry run: full preflight, no signature.
node bin/runway.mjs plan --account B --sponsor challenge --method run --arg 1

# Broadcast only when the preflight is acceptable.
node bin/runway.mjs send --account B --sponsor challenge --method run --arg 1 --broadcast

# Intentional boundary test: sign even though preflight blocks.
node bin/runway.mjs send --account A --sponsor challenge --method run --arg 1 \
  --gas-limit 400000 --broadcast --force --label "gas-cap decline"
```

Useful options: `--gas-limit`, `--max-fee-gwei`, `--tip-gwei`, `--calldata`,
`--value`, `--payer-data`, `--json`, `--label`.

---

## Repository layout

```
bin/runway.mjs              CLI: selfcheck, accounts, doctor, plan, send, inspect, monitor, verify
src/sponsored-tx.mjs        type 0x53 RLP encoder/decoder/signer
src/context.mjs             8-field PaymentContext builder and willPay/checkPayment codecs
src/preflight.mjs           sponsor preview, target simulation, quota math, risk verdict
src/classify.mjs            receipt classification and fee attribution
src/state.mjs               account, sponsor, registry, and snapshot readers
src/rpc.mjs                 retrying RPC client with DNS/DoH/pinned-IP fallback
src/send.mjs                snapshot -> sign -> broadcast -> receipt -> journal
scripts/verify-boundaries.mjs  boundary suite (preview / reverify / broadcast)
scripts/scan-secrets.mjs    commit-time secret scanner
test/                       offline codec, classifier, and scanner tests
evidence/                   snapshots, receipts, preflight logs, boundary suite
docs/                       protocol notes, evidence, fee attribution, submission text
reference/                  Apache-2.0 Pharos starter-kit contracts and NOTICE
warmup/                     completed warmup evidence and starter-kit source
```

---

## Evidence

- [`SUBMISSION_PROOF.md`](SUBMISSION_PROOF.md) — Account B control and boundary
  transaction hashes for the challenge form
- `evidence/snapshot-before.json` — account/quota state before the suite
- `evidence/snapshot-after.json` — account/quota state after the suite
- `evidence/boundary-suite.json` — classifications, checks, and invariants
- `evidence/receipts/*.json` — raw receipt, transaction, and inspection per case
- `evidence/logs/*.preflight.json` — full preflight output per case
- `evidence/journal.jsonl` — append-only send journal
- `evidence/reverify.json` — latest no-spend re-verification

See [`docs/EVIDENCE.md`](docs/EVIDENCE.md) for the numbers,
[`docs/FEE-ATTRIBUTION.md`](docs/FEE-ATTRIBUTION.md) for the fee model,
[`docs/PROTOCOL.md`](docs/PROTOCOL.md) for the `0x53`/`PaymentContext` details,
and [`docs/SUBMISSION.md`](docs/SUBMISSION.md) for the challenge form answers.

The completed warmup lives in [`warmup/`](warmup/README.md), including the
successful FaucetSponsor transaction and the intentional sponsor decline that
motivated Runway.

---

## Scope and limitations

- Runway targets the Atlantic `v18` / `v0.19` protocol surface: type `0x53`,
  `willPay(PaymentContext)`, and `SponsorRegistry`.
- The public docs do not document `0x53` or `PaymentContext`. The encoder is
  derived from the official starter kit and verified against live receipts and
  the deployed contracts in [`reference/`](reference/).
- The public RPC rejects `debug_traceTransaction`, so classification uses receipt
  logs, sender balance deltas, and quota snapshots rather than internal traces.
- A preflight is a snapshot of `latest`. State can change before inclusion; the
  receipt is the source of truth.
- This is testnet tooling. Do not point it at mainnet assets without reviewing
  the sponsor contracts and fee policy.

## License and attribution

Apache-2.0. See [`LICENSE`](LICENSE).

`reference/ChallengeSponsor.sol`, `reference/ReferenceApp.sol`, and
`reference/ISponsor.sol` are upstream Pharos starter-kit material, used under
Apache-2.0; see [`reference/NOTICE`](reference/NOTICE). The `0x53` codec and
protocol notes are adapted from the official `pharos-sponsored-tx` skill and
verified on-chain. AI assistance was used to build and document this project;
all on-chain claims are backed by the receipts in `evidence/`.
