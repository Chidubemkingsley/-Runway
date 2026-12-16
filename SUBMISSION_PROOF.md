# Submission proof

**Project:** Runway — sponsored-transaction preflight and fee attribution
**Track:** Preflight Guard / Monitor (SDK or CLI)
**Network:** Pharos Atlantic Testnet, chain ID `688689`
**Sponsor:** `ChallengeSponsor` at `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`
**Account B:** `0x8dc7557d044A94c75Fa1Bc1d9216494E56902375`

All transactions are confirmed on
[atlantic.pharosscan.xyz](https://atlantic.pharosscan.xyz). Explorer links are
included below. The full receipts, balances, quota snapshots, and invariant
report are in [`evidence/`](evidence/), with a narrative in
[`docs/EVIDENCE.md`](docs/EVIDENCE.md).

---

## Account B control transaction

**`0x93010a8545239c54d6c3f50e8285dc66e0a93796ac9be6ae221b6d9bdbab3bca`**

<https://atlantic.pharosscan.xyz/tx/0x93010a8545239c54d6c3f50e8285dc66e0a93796ac9be6ae221b6d9bdbab3bca>

- Type `0x53`, status **success**
- Call: `ReferenceApp.run(1)`
- Sponsor decision: **Approved**
- Gas used / limit: `34,266 / 53,477`
- Fee bearer: **sponsor**
- B native balance delta: `0`
- B quota delta: `0.000053477 PHRS` (reserved `gasLimit * maxFeePerGas`)

Proves the legitimate Account B quota remains usable.

---

## Boundary 1 — approved application revert

**`0x59d2581a7160416f3d78a24f4607cec7053c6ed5ab202871914772ed34240458`**

<https://atlantic.pharosscan.xyz/tx/0x59d2581a7160416f3d78a24f4607cec7053c6ed5ab202871914772ed34240458>

- Account A, call `ReferenceApp.run(0)` → `ZeroInput()` revert
- Type `0x53`, status **failed**
- Sponsor decision: **Approved** (`QuotaReserved` present)
- Gas used / limit: `34,233 / 150,000`
- Fee bearer: **sponsor**
- A native balance delta: `0`
- A quota delta: `0.00015 PHRS`

Proves an application revert after approval still consumes quota and charges
the sponsor.

---

## Boundary 2 — gas-cap decline

**`0x824ae05428458cfe1ae0dfe2a6f2088e03ca5a0d46913369a531fc415c121f16`**

<https://atlantic.pharosscan.xyz/tx/0x824ae05428458cfe1ae0dfe2a6f2088e03ca5a0d46913369a531fc415c121f16>

- Account A, gas limit `400,000` > sponsor cap `300,000`
- Type `0x53`, status **failed**
- Sponsor decision: **Declined** (`GasLimitTooHigh`); no `QuotaReserved`
- Gas used / limit: `28,318 / 400,000`
- Fee bearer: **sender A**
- A native balance delta: `-0.000028318 PHRS`
- A quota delta: `0`

Proves an invalid request is blocked without consuming A's or B's quota, and
the sender pays when the sponsor declines.

---

## Boundary 3 — zero-quota identity spoof

**`0xf7198a171db791e3621cd974ae45cf5d106d8fb13d575f3e20a1f82b0ce543d7`**

<https://atlantic.pharosscan.xyz/tx/0xf7198a171db791e3621cd974ae45cf5d106d8fb13d575f3e20a1f82b0ce543d7>

- Account C, `run(1)` with Account A's address encoded in `payerData`
- Type `0x53`, status **failed**
- Sponsor decision: **Declined** (`InsufficientBudget`); no `QuotaReserved`
- Gas used / limit: `29,120 / 150,000`
- Fee bearer: **sender C**
- C native balance delta: `-0.00002912 PHRS`
- A and B quota deltas: `0`

Proves the sponsor keys the budget on `ctx.sender` / `msg.sender`, not
`payerData`, and that C cannot spend A's quota.

---

## Reproduce

```bash
git clone https://github.com/Chidubemkingsley/-Runway.git
cd ./-Runway
npm ci
npm test
npm run verify       # re-fetches all four receipts; no keys needed, no broadcasts
```

`npm run verify` prints `matchesSaved=true` per case and exits non-zero on any
drift.
