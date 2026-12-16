# Pharos Atlantic Warmup — Completed

> **Preserved evidence copy.** This directory records the completed warmup. The
> original `.env` was intentionally **not** copied. To rerun the starter kit,
> provide your own keys through the main project `.env` or `warmup/kit/.env`.
> The “no ChallengeSponsor transaction” note below is historical; the later
> boundary suite is recorded in `../evidence/`.

Executed on **2026-12-12 UTC** against **Pharos Atlantic Testnet** (chain ID `688689`),
inside the campaign window **2026-12-07 to 2026-12-17**.

| Campaign detail | Value |
|---|---|
| Team | **Team Awesome** |
| Technical baseline | **v18.0** |
| Network / chain ID | Pharos Atlantic Testnet / `688689` |
| Gas token | `PHRS` |
| Reward pool | 1,500 PROS across the top five submissions |
| Registration | Confirmed by account owner (MetaMask network added, team registered) |
| Registration form | https://forms.gle/7hU3vY5B9r3NMEKi7 |
| Submission form | https://forms.gle/MZh3wVj4VYKg8qb36 |

This folder contains the working setup, the two required transactions, and the
on-chain evidence. The transaction flow uses Pharos **type `0x53` native
sponsored transactions** (sender signs, sponsor pays gas via `SponsorRegistry`).

## Accounts

| Account | Address |
|---|---|
| A (warmup sender) | `0xAE78Ae7770437Fc890396C6883C1d85d3EdB8AE7` |
| B | `0x8dc7557d044A94c75Fa1Bc1d9216494E56902375` |
| C | `0x5B26BD0FFe9674E6434B97aC7361E41Ab2a6f633` |

All three were already activated on-chain (nonce `1`, native balance
`0.069979 PHRS`). No separate activation transaction was needed.

## Results

| Step | Transaction | Result |
|---|---|---|
| Valid sponsored call | [`0xb481626f…566f67`](https://atlantic.pharosscan.xyz/tx/0xb481626fa015b98ea6767cb83c48b3d9d4f032ef41a34c8fd33a024979566f67) | `SUCCESS`, type `0x53`, sponsor paid `0.000060527 PHRS`, sender delta `0` |
| Intentionally rejected request | [`0x3422fc97…427497`](https://atlantic.pharosscan.xyz/tx/0x3422fc97cbdd9649b0d5e53956952d5fdcbce10f4aa645e320cf07d550427497) | Included with `status 0x0`; FaucetSponsor declined; sender paid `0.00003107 PHRS`; allowance unchanged |
| Extra attempt (not the rejection) | [`0x9fcf9e64…c34404a`](https://atlantic.pharosscan.xyz/tx/0x9fcf9e6414f8b23599889ca1891e1177c52a94a1f02ef465237301322c34404a) | Approved and sponsored; kept for transparency |

The rejection is a **sponsor decline**, not an application-level revert:

- The target call `currentPeriod()` is a known-good call (it succeeded in the valid transaction).
- The failed receipt has **no** `QuotaReserved` sponsor log.
- FaucetSponsor allowance stayed at `0.00840668 PHRS` before and after.
- The sender, not the sponsor, paid the `0.00003107 PHRS` fee.

The first rejection attempt was approved because the starter kit sized it from
`eth_gasPrice` (10 gwei) while the effective base fee was 1 gwei, so
`1.5M × 1 gwei = 0.0015 PHRS` remained under the allowance. The actual
rejection uses `12M × 1 gwei = 0.012 PHRS`, which exceeds both the remaining
allowance and the `0.01 PHRS` daily cap.

## Checklist

- [x] Add/verify Pharos Atlantic Testnet (`688689`) — confirmed added to MetaMask; RPC and contracts verified in `kit/config.atlantic.json` and `.env`
- [x] Register for the challenge — confirmed as **Team Awesome**
- [x] Check wallet activation status — all three accounts active
- [x] Activate wallet if necessary — not required
- [x] Send one successful FaucetSponsor transaction
- [x] Send one intentionally rejected request
- [x] Compare receipts, fee attribution, and sender balances
- [x] Save transaction hashes and screenshots

## Evidence files

| File | Contents |
|---|---|
| `campaign-info.txt` | Team, campaign window, baseline, forms, registration status |
| `core-challenge-preflight.txt` | A/B/C ChallengeSponsor budgets and readiness for the main challenge |
| `activation-status.txt` | Pre-warmup nonce/code/balance for A, B, C |
| `balance-before.txt` | Balances and A's FaucetSponsor allowance before any transaction |
| `successful-transaction.txt` | Valid `0x53` receipt, gas, fee bearer, quota log, explorer link |
| `rejected-transaction.txt` | Included `status 0x0` receipt, decline evidence, fee attribution, preview caveat |
| `balance-after.txt` | Final A/B/C balances, A allowance, registry locked balance |
| `screenshots/successful-transaction.png` | PharosScan success page |
| `screenshots/rejected-transaction.png` | PharosScan failed page (included decline) |
| `screenshots/account-a-after.png` | Account A history and final balance |

## Setup / reproduction

The official starter kit is vendored under `kit/`. The environment file is at
the project root and is symlinked into `kit/.env`:

```bash
cd kit
npm ci
./lab selfcheck
./lab preflight
```

Commands that produced the evidence:

```bash
# valid sponsored transaction
./lab warmup --account A --ci --broadcast

# actual over-quota rejection (pins gasPrice=1 gwei and gasLimit=12,000,000)
node scripts/reject.mjs

# regenerate the text evidence from chain receipts
node scripts/write-evidence.mjs
```

## Next: core challenge readiness

A read-only preflight of ChallengeSponsor shows the cohort budgets are live:

| Account | Granted | Remaining | Revert calls affordable |
|---|---|---:|---:|
| A | yes | 0.02 PROS | 13 |
| B | yes | 0.01 PROS | 6 |
| C | no | 0.00 PROS | 0 |

No ChallengeSponsor transaction has been sent yet. B is still clean for the
mandatory successful control transaction. See `core-challenge-preflight.txt`.

## Security

`.env` contains the A/B/C private keys. It is mode `600` and ignored by
`.gitignore`. Do not commit, upload, or share this folder with `.env` included.
The `kit/reports/` JSON files are scrubbed of private keys but still contain
transaction details.

## Notes

- Native token symbol: `PHRS` (`PROS` is used in some Pharos docs; the explorer shows `PHRS`).
- FaucetSponsor: `0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356`
- TargetedSponsor: `0x78e4F60a08118F57b63f063bAC296cC38a4adA66`
- SponsorRegistry: `0x6971878d08a820dcd2ac83a879752788ade4f6c5`
