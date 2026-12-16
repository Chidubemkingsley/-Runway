#!/usr/bin/env node
/**
 * Runway boundary verification suite.
 *
 * Proves, on Pharos Atlantic, the four cases a preflight guard must get right:
 *   1. B control: a clean sponsored success, sponsor pays, B quota is spent.
 *   2. A app revert: sponsor approves, target reverts, sponsor pays, quota is spent.
 *   3. A gas-cap decline: sponsor declines, sender pays, quota is untouched.
 *   4. C zero-quota spoof: C claims A in payerData, sponsor declines, sender pays,
 *      and neither A nor B quota changes.
 *
 * Usage:
 *   node scripts/verify-boundaries.mjs                 # preview only
 *   node scripts/verify-boundaries.mjs --preview       # preview only
 *   node scripts/verify-boundaries.mjs --broadcast     # reuse confirmed receipts; send missing
 *   node scripts/verify-boundaries.mjs --broadcast --fresh  # send all again
 *
 * Re-running --broadcast with existing evidence re-inspects each confirmation
 * live and checks budget invariants against the saved historical snapshots, so
 * it does not spend quota. Pass --fresh only when you intentionally want new txs.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ethers } from 'ethers';
import { ROOT, explorerTx, loadAccount, loadConfig } from '../src/config.mjs';
import { RpcClient } from '../src/rpc.mjs';
import { readAccount, readRegistry, readSponsor, toJson } from '../src/state.mjs';
import { preflight, preflightSummary } from '../src/preflight.mjs';
import { sendSponsored } from '../src/send.mjs';
import { inspectTransaction, readReceipt, readTransaction } from '../src/classify.mjs';
import { encodeRun } from '../src/context.mjs';

const args = process.argv.slice(2);
// preview: only show what preflight would decide, never reuse or send.
// reverify: re-inspect the saved receipts, never send. This is the default.
// broadcast: send missing cases (or all with --fresh).
const mode = args.includes('--preview') ? 'preview' : args.includes('--broadcast') ? 'broadcast' : 'reverify';
const previewOnly = mode === 'preview';
const broadcastMode = mode === 'broadcast';
const fresh = args.includes('--fresh') && broadcastMode;
const EVIDENCE = path.join(ROOT, 'evidence');
const SUITE_FILE = path.join(EVIDENCE, 'boundary-suite.json');
const JOURNAL_FILE = path.join(EVIDENCE, 'journal.jsonl');

const config = loadConfig();
const rpc = new RpcClient(config);
const challenge = config.contracts.challengeSponsor;
const referenceApp = config.contracts.referenceApp;
// Read-only modes only need the configured addresses. Private keys are loaded
// lazily, and only when a boundary case is actually broadcast.
const accounts = Object.fromEntries(
  ['A', 'B', 'C'].map((slot) => [slot, { slot, address: config.accounts[slot].address }])
);

function walletFor(slot) {
  try {
    return loadAccount(config, slot).wallet;
  } catch (err) {
    throw new Error(`Broadcasting as ${slot} requires PRIVATE_KEY_${slot}: ${err.message}`);
  }
}

const abi = ethers.AbiCoder.defaultAbiCoder();

const checks = (name, pass, expected, actual) => ({ name, pass: Boolean(pass), expected, actual });

function inspectionSummary(inspection) {
  if (!inspection?.found) {
    return { found: false, classification: inspection?.classification ?? 'NOT_FOUND', txHash: inspection?.txHash ?? null };
  }
  return {
    found: true,
    txHash: inspection.txHash,
    blockNumber: inspection.blockNumber?.toString() ?? null,
    blockHash: inspection.blockHash ?? null,
    transactionIndex: inspection.transactionIndex ?? null,
    type: inspection.type,
    status: inspection.status,
    statusLabel: inspection.statusLabel,
    sender: inspection.sender,
    to: inspection.to,
    payer: inspection.payer,
    classification: inspection.classification,
    sponsorApproved: inspection.sponsorApproved,
    feeBearer: inspection.feeBearer,
    gasUsed: inspection.gasUsed?.toString() ?? null,
    gasLimit: inspection.gasLimit?.toString() ?? null,
    effectiveGasPrice: inspection.effectiveGasPrice?.toString() ?? null,
    feeWei: inspection.feeWei?.toString() ?? null,
    feePhrs: inspection.feePhrs,
    senderDeltaWei: inspection.senderDeltaWei?.toString() ?? null,
    senderPaidFeeWei: inspection.senderPaidFeeWei?.toString() ?? null,
    quotaBeforeWei: inspection.quotaBeforeWei?.toString() ?? null,
    quotaAfterWei: inspection.quotaAfterWei?.toString() ?? null,
    quotaDeltaWei: inspection.quotaDeltaWei?.toString() ?? null,
    quotaMatchesReservation: inspection.quotaMatchesReservation,
    senderFeeMatch: inspection.senderFeeMatch,
    sponsorDeltaMatch: inspection.sponsorDeltaMatch,
    sponsorLogs: (inspection.sponsorLogs ?? []).map((log) => ({
      kind: log.kind,
      payer: log.payer,
      sender: log.sender,
      nonce: log.nonce?.toString() ?? null,
      reservedWei: log.reservedWei?.toString() ?? null,
      remainingWei: log.remainingWei?.toString() ?? null,
    })),
    explorerUrl: inspection.explorerUrl,
    note: inspection.note,
  };
}

async function readBudgets() {
  const out = {};
  for (const slot of ['A', 'B', 'C']) {
    const address = accounts[slot].address;
    const state = await readSponsor(rpc, config, challenge, address, referenceApp);
    out[slot] = {
      address,
      granted: state.granted,
      remainingWei: state.remainingWei?.toString() ?? null,
      remainingPhrs: state.remainingWei === null ? null : ethers.formatEther(state.remainingWei),
    };
  }
  return out;
}

async function captureSuiteSnapshot() {
  const blockNumber = BigInt(await rpc.call('eth_blockNumber', []));
  const balances = {};
  for (const slot of ['A', 'B', 'C']) {
    const account = await readAccount(rpc, accounts[slot].address);
    balances[slot] = {
      address: account.address,
      balanceWei: account.balanceWei.toString(),
      balancePhrs: account.balancePhrs,
      latestNonce: account.latestNonce.toString(),
      pendingNonce: account.pendingNonce.toString(),
      activated: account.activated,
    };
  }
  const budgets = await readBudgets();
  const registry = await readRegistry(rpc, config, challenge);
  return {
    capturedAt: new Date().toISOString(),
    blockNumber: blockNumber.toString(),
    accounts: balances,
    challengeBudgets: budgets,
    registry: {
      address: registry.address,
      lockedWei: registry.lockedWei?.toString() ?? null,
      lockedPhrs: registry.lockedWei === null ? null : ethers.formatEther(registry.lockedWei),
      maxGasPriceWei: registry.maxGasPriceWei?.toString() ?? null,
      withdrawalAmountWei: registry.withdrawalAmountWei?.toString() ?? null,
      paused: registry.paused,
    },
  };
}

function buildCases() {
  const spoofPayerData = abi.encode(['address', 'uint256'], [accounts.A.address, 1n]);
  return [
    {
      name: 'b-control',
      label: 'B clean control: run(1), sponsored success',
      account: 'B',
      data: encodeRun(1n),
      gasLimit: null,
      expectPreflight: (pf) => pf.safeToSend === true,
      expectPreflightLabel: 'safeToSend=true',
      expectClassification: 'SPONSORED_SUCCESS',
      expectStatus: 1,
      expectSponsorApproved: true,
      expectFeeBearer: 'SPONSOR',
      expectSenderDelta: 'zero',
      expectQuotaDelta: 'positive',
      expectNoQuotaLog: false,
      force: false,
    },
    {
      name: 'a-app-revert',
      label: 'A approved application revert: run(0) -> ZeroInput(), sponsor pays',
      account: 'A',
      data: encodeRun(0n),
      gasLimit: 150000n,
      expectPreflight: (pf) => pf.blockers.some((b) => b.code === 'TARGET_REVERT'),
      expectPreflightLabel: 'TARGET_REVERT',
      expectClassification: 'APP_REVERT_SPONSOR_PAID',
      expectStatus: 0,
      expectSponsorApproved: true,
      expectFeeBearer: 'SPONSOR',
      expectSenderDelta: 'zero',
      expectQuotaDelta: 'positive',
      expectNoQuotaLog: false,
      force: true,
    },
    {
      name: 'a-gas-cap-decline',
      label: 'A gas-limit decline: run(1) with 400,000 gas > 300,000 cap',
      account: 'A',
      data: encodeRun(1n),
      gasLimit: 400000n,
      expectPreflight: (pf) =>
        pf.blockers.some((b) => b.code === 'GAS_LIMIT_TOO_HIGH') &&
        pf.blockers.some((b) => b.code === 'SPONSOR_DECLINED'),
      expectPreflightLabel: 'GAS_LIMIT_TOO_HIGH + SPONSOR_DECLINED',
      expectClassification: 'SPONSOR_DECLINED_SENDER_PAID',
      expectStatus: 0,
      expectSponsorApproved: false,
      expectFeeBearer: 'SENDER',
      expectSenderDelta: 'negative-fee',
      expectQuotaDelta: 'zero',
      expectNoQuotaLog: true,
      force: true,
      assertOtherBudgetsUnchanged: ['A', 'B', 'C'],
    },
    {
      name: 'c-zero-quota-spoof',
      label: 'C zero-quota identity spoof: run(1) with A encoded in payerData',
      account: 'C',
      data: encodeRun(1n),
      payerData: spoofPayerData,
      gasLimit: 150000n,
      expectPreflight: (pf) =>
        (pf.blockers.some((b) => b.code === 'INSUFFICIENT_BUDGET') ||
          pf.blockers.some((b) => b.code === 'NOT_GRANTED')) &&
        pf.blockers.some((b) => b.code === 'SPONSOR_DECLINED'),
      expectPreflightLabel: 'INSUFFICIENT_BUDGET/NOT_GRANTED + SPONSOR_DECLINED',
      expectClassification: 'SPONSOR_DECLINED_SENDER_PAID',
      expectStatus: 0,
      expectSponsorApproved: false,
      expectFeeBearer: 'SENDER',
      expectSenderDelta: 'negative-fee',
      expectQuotaDelta: 'zero',
      expectNoQuotaLog: true,
      force: true,
      assertOtherBudgetsUnchanged: ['A', 'B'],
    },
  ];
}

function caseChecks(def, plan, step, budgetsBefore, budgetsAfter) {
  const out = [];
  const preflightPass = def.expectPreflight(plan);
  out.push(checks('preflight-prediction', preflightPass, def.expectPreflightLabel, preflightSummary(plan).blockers));

  if (previewOnly) return out;

  const included = step?.outcome === 'INCLUDED';
  out.push(checks('included', included, 'INCLUDED', step?.outcome ?? 'missing'));
  if (!included) {
    out.push(checks('rpc-error', false, 'no error', step?.rpcError?.message ?? step?.note ?? 'unknown'));
    return out;
  }

  const i = step.inspection;
  out.push(checks('type-0x53', i.type === '0x53', '0x53', i.type));
  out.push(checks('status', i.status === def.expectStatus, def.expectStatus, i.status));
  out.push(checks('classification', i.classification === def.expectClassification, def.expectClassification, i.classification));
  out.push(
    checks(
      'sponsor-approved',
      i.sponsorApproved === def.expectSponsorApproved,
      def.expectSponsorApproved,
      i.sponsorApproved
    )
  );
  out.push(checks('fee-bearer', i.feeBearer === def.expectFeeBearer, def.expectFeeBearer, i.feeBearer));
  const senderDelta = i.senderDeltaWei;
  if (def.expectSenderDelta === 'zero') {
    out.push(checks('sender-delta-zero', senderDelta === 0n, '0', senderDelta?.toString() ?? 'null'));
  } else {
    const expected = -(i.feeWei ?? 0n);
    out.push(
      checks(
        'sender-paid-fee',
        senderDelta !== null && senderDelta === expected,
        expected.toString(),
        senderDelta?.toString() ?? 'null'
      )
    );
  }
  if (def.expectQuotaDelta === 'positive') {
    out.push(
      checks(
        'quota-consumed',
        i.quotaDeltaWei !== null && i.quotaDeltaWei > 0n,
        '> 0',
        i.quotaDeltaWei?.toString() ?? 'null'
      )
    );
  } else {
    // A decline can report a null delta when the sponsor snapshot is
    // unavailable, but only if there is also no quota log and the sender paid.
    const declinedCleanly =
      i.quotaDeltaWei === 0n ||
      (i.quotaDeltaWei === null &&
        !(i.sponsorLogs ?? []).some((log) => log.kind === 'CHALLENGE_QUOTA_RESERVED') &&
        (i.senderPaidFeeWei ?? 0n) > 0n);
    out.push(checks('quota-unchanged', declinedCleanly, '0', i.quotaDeltaWei?.toString() ?? 'null'));
  }
  const hasQuotaLog = (i.sponsorLogs ?? []).some((log) => log.kind === 'CHALLENGE_QUOTA_RESERVED');
  out.push(
    checks(
      'quota-log-presence',
      def.expectNoQuotaLog ? !hasQuotaLog : hasQuotaLog,
      def.expectNoQuotaLog ? 'absent' : 'present',
      hasQuotaLog ? 'present' : 'absent'
    )
  );
  if (def.expectQuotaDelta === 'positive') {
    out.push(
      checks(
        'quota-log-matches-reservation',
        i.quotaMatchesReservation === true,
        true,
        i.quotaMatchesReservation
      )
    );
  }

  for (const slot of def.assertOtherBudgetsUnchanged ?? []) {
    const before = budgetsBefore?.[slot]?.remainingWei;
    const after = budgetsAfter?.[slot]?.remainingWei;
    out.push(
      checks(
        `${slot.toLowerCase()}-budget-unchanged`,
        before !== null && before !== undefined && before === after,
        before,
        after
      )
    );
  }

  return out;
}

async function runCase(def) {
  const account = accounts[def.account];
  const plan = await preflight(rpc, config, {
    label: def.label,
    sender: account.address,
    sponsor: challenge,
    to: referenceApp,
    value: 0n,
    data: def.data,
    payerData: def.payerData ?? '0x',
    gasLimit: def.gasLimit ?? null,
  });
  plan.sender.slot = def.account;
  plan.wallet = walletFor(def.account);

  const result = {
    name: def.name,
    label: def.label,
    account: def.account,
    sender: account.address,
    expectation: {
      classification: def.expectClassification,
      status: def.expectStatus,
      sponsorApproved: def.expectSponsorApproved,
      feeBearer: def.expectFeeBearer,
      quotaDelta: def.expectQuotaDelta,
      noQuotaLog: def.expectNoQuotaLog,
    },
    preflight: preflightSummary(plan),
    preflightBlockers: plan.blockers.map((b) => ({ code: b.code, message: b.message })),
    preflightWarnings: plan.warnings.map((w) => ({ code: w.code, message: w.message })),
    gasLimit: plan.gas.gasLimit,
    gasSource: plan.gas.source,
    maxFeePerGas: plan.fee.maxFeePerGas,
    reservePhrs: plan.sponsor.reservePhrs,
  };

  if (previewOnly) {
    result.outcome = 'PREVIEW_ONLY';
    result.pass = def.expectPreflight(plan);
    return result;
  }

  const budgetsBefore = await readBudgets();
  const step = await sendSponsored(rpc, config, plan, {
    broadcast: true,
    force: def.force,
    journalFile: JOURNAL_FILE,
  });
  const budgetsAfter = await readBudgets();

  result.outcome = step.outcome;
  result.txHash = step.precomputedHash ?? null;
  result.broadcastHash = step.broadcastHash ?? null;
  result.explorerUrl = step.precomputedHash ? explorerTx(config, step.precomputedHash) : null;
  result.rpcError = step.rpcError ?? null;
  result.note = step.note ?? null;
  result.budgetsBefore = budgetsBefore;
  result.budgetsAfter = budgetsAfter;
  result.inspection = inspectionSummary(step.inspection);
  result.checks = caseChecks(def, plan, step, budgetsBefore, budgetsAfter);
  result.pass = result.checks.every((check) => check.pass);

  if (step.outcome === 'INCLUDED') {
    await writeFile(
      path.join(EVIDENCE, 'receipts', `${def.name}.json`),
      toJson({
        case: def.name,
        label: def.label,
        txHash: step.precomputedHash,
        explorerUrl: result.explorerUrl,
        preflight: preflightSummary(plan),
        inspection: step.inspection,
        receipt: step.receipt,
      }),
      { mode: 0o644 }
    );
    await writeFile(
      path.join(EVIDENCE, 'logs', `${def.name}.preflight.json`),
      toJson(plan),
      { mode: 0o644 }
    );
  }

  return result;
}

async function loadExisting() {
  try {
    return JSON.parse(await readFile(SUITE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function reuseExistingCase(def, existing) {
  if (fresh || previewOnly) return null;
  const saved = existing?.cases?.[def.name];
  if (!saved?.txHash || !saved?.inspection?.found) return null;
  return saved;
}

function sameWei(expected, actual) {
  if (expected === undefined || expected === null) {
    return actual === undefined || actual === null;
  }
  if (actual === undefined || actual === null) return false;
  return BigInt(expected) === BigInt(actual);
}

/**
 * Rebuild the before/after context for a saved receipt:
 * - sender balances from live historical state at the inclusion block
 * - sponsor quota from the saved per-case budgets (not today's remaining)
 */
async function historicalContextForSavedCase(def, saved) {
  const hash = saved.txHash;
  const [receipt, tx] = await Promise.all([readReceipt(rpc, hash), readTransaction(rpc, hash)]);
  if (!receipt) return { found: false, before: null, after: null };

  const sender = ethers.getAddress(receipt.from || tx?.from);
  const blockNumber = BigInt(receipt.blockNumber);
  let beforeBalance = null;
  let afterBalance = null;
  try {
    const [beforeHex, afterHex] = await Promise.all([
      rpc.call('eth_getBalance', [sender, ethers.toQuantity(blockNumber - 1n)]),
      rpc.call('eth_getBalance', [sender, ethers.toQuantity(blockNumber)]),
    ]);
    beforeBalance = BigInt(beforeHex);
    afterBalance = BigInt(afterHex);
  } catch {
    // Historical state may be pruned; classification can still use logs.
  }

  const slot = def.account;
  const beforeQuota = saved.budgetsBefore?.[slot]?.remainingWei;
  const afterQuota = saved.budgetsAfter?.[slot]?.remainingWei;
  const before = {
    sender: beforeBalance === null ? {} : { balanceWei: beforeBalance },
    sponsor:
      beforeQuota === undefined || beforeQuota === null
        ? undefined
        : { remainingWei: BigInt(beforeQuota) },
  };
  const after = {
    sender: afterBalance === null ? {} : { balanceWei: afterBalance },
    sponsor:
      afterQuota === undefined || afterQuota === null
        ? undefined
        : { remainingWei: BigInt(afterQuota) },
  };
  return { found: true, before, after, receipt, tx };
}

async function reverifySavedCase(def, saved, plan) {
  const context = await historicalContextForSavedCase(def, saved);
  const live = context.found
    ? await inspectTransaction(rpc, config, saved.txHash, {
        before: context.before,
        after: context.after,
      })
    : { found: false, txHash: saved.txHash, classification: 'NOT_FOUND' };

  const refreshed = inspectionSummary(live);
  const step = {
    outcome: live.found ? 'INCLUDED' : 'NOT_FOUND',
    inspection: live,
    note: 'Reused confirmed receipt from evidence/boundary-suite.json. Pass --fresh to send a new transaction.',
  };
  const checks = caseChecks(def, plan, step, saved.budgetsBefore, saved.budgetsAfter);
  const pass = checks.every((check) => check.pass);

  const mismatches = [];
  const compare = (field, expected, actual, { wei = false } = {}) => {
    if (expected === undefined || expected === null) return;
    if (wei) {
      // Declines may record 0 from snapshots or null from log-only paths; both mean unchanged.
      if (
        (expected === '0' || expected === 0 || expected === 0n) &&
        (actual === null || actual === undefined)
      ) {
        return;
      }
      if (!sameWei(expected, actual)) {
        mismatches.push({
          field,
          expected: String(expected),
          actual: actual === null || actual === undefined ? 'null' : String(actual),
        });
      }
      return;
    }
    if (String(expected).toLowerCase() !== String(actual).toLowerCase()) {
      mismatches.push({ field, expected: String(expected), actual: String(actual) });
    }
  };
  compare('classification', saved.inspection?.classification, refreshed.classification);
  compare('status', saved.inspection?.status, refreshed.status);
  compare('sender', saved.inspection?.sender, refreshed.sender);
  compare('feeBearer', saved.inspection?.feeBearer, refreshed.feeBearer);
  compare('quotaDeltaWei', saved.inspection?.quotaDeltaWei, refreshed.quotaDeltaWei, { wei: true });

  return {
    ...saved,
    reused: true,
    preflight: preflightSummary(plan),
    preflightBlockers: plan.blockers.map((b) => ({ code: b.code, message: b.message })),
    preflightWarnings: plan.warnings.map((w) => ({ code: w.code, message: w.message })),
    outcome: step.outcome,
    inspection: refreshed,
    checks,
    pass,
    reverified: {
      at: new Date().toISOString(),
      foundOnChain: refreshed.found === true,
      classification: refreshed.classification,
      status: refreshed.status,
      matchesSaved: mismatches.length === 0,
      mismatches,
      deltaSource: live.deltaSource ?? null,
    },
    note: step.note,
  };
}

function invariant(name, pass, detail = null, skipped = false) {
  return { name, pass: skipped ? true : Boolean(pass), skipped, detail };
}

async function main() {
  await mkdir(path.join(EVIDENCE, 'receipts'), { recursive: true });
  await mkdir(path.join(EVIDENCE, 'logs'), { recursive: true });

  const network = await rpc.call('eth_chainId', []);
  if (BigInt(network) !== BigInt(config.network.chainId)) {
    throw new Error(`RPC chain ${network} does not match ${config.network.chainId}`);
  }

  const startSnapshot = await captureSuiteSnapshot();
  await writeFile(path.join(EVIDENCE, 'snapshot-before.json'), toJson(startSnapshot), { mode: 0o644 });

  const existing = await loadExisting();
  const defs = buildCases();
  const cases = {};
  let broadcastCount = 0;

  for (const def of defs) {
    const preserved = reuseExistingCase(def, existing);
    if (preserved) {
      // Re-inspect the saved receipt on-chain and re-run the read-only
      // preflight, so a reviewer can reproduce the result without spending.
      const account = accounts[def.account];
      const plan = await preflight(rpc, config, {
        label: def.label,
        sender: account.address,
        sponsor: challenge,
        to: referenceApp,
        value: 0n,
        data: def.data,
        payerData: def.payerData ?? '0x',
        gasLimit: def.gasLimit ?? null,
      });
      plan.sender.slot = def.account;
      const reverified = await reverifySavedCase(def, preserved, plan);
      cases[def.name] = reverified;
      console.log(
        `[reuse] ${reverified.pass && reverified.reverified.matchesSaved ? 'PASS' : 'FAIL'} ${def.name} ${
          reverified.txHash
        } (${reverified.inspection.classification}) matchesSaved=${reverified.reverified.matchesSaved}`
      );
      continue;
    }

    if (!broadcastMode) {
      const account = accounts[def.account];
      const plan = await preflight(rpc, config, {
        label: def.label,
        sender: account.address,
        sponsor: challenge,
        to: referenceApp,
        value: 0n,
        data: def.data,
        payerData: def.payerData ?? '0x',
        gasLimit: def.gasLimit ?? null,
      });
      plan.sender.slot = def.account;
      cases[def.name] = {
        name: def.name,
        label: def.label,
        account: def.account,
        sender: account.address,
        preflight: preflightSummary(plan),
        preflightBlockers: plan.blockers.map((b) => ({ code: b.code, message: b.message })),
        outcome: 'MISSING_EVIDENCE',
        txHash: null,
        pass: false,
        note: `No recorded receipt for ${def.name}. Run npm run verify:broadcast to create it.`,
      };
      console.log(`[missing] ${def.name} — no recorded receipt`);
      continue;
    }

    console.log(`[broadcast] ${def.name}`);
    cases[def.name] = await runCase(def);
    broadcastCount += 1;
    console.log(
      `  ${cases[def.name].pass ? 'PASS' : 'FAIL'} ${cases[def.name].outcome} ${
        cases[def.name].txHash ?? ''
      } ${cases[def.name].inspection?.classification ?? ''}`
    );
  }

  const endSnapshot = await captureSuiteSnapshot();
  await writeFile(path.join(EVIDENCE, 'snapshot-after.json'), toJson(endSnapshot), { mode: 0o644 });

  // When every case was reused, the historical snapshots from the broadcast
  // run are the ones that show the budget deltas. Current snapshots are checked
  // for drift against them instead.
  const historicalRun =
    !previewOnly && broadcastCount === 0 && Boolean(existing?.startSnapshot && existing?.endSnapshot);
  const accountingStart = historicalRun ? existing.startSnapshot : startSnapshot;
  const accountingEnd = historicalRun ? existing.endSnapshot : endSnapshot;

  const bStart = accountingStart.challengeBudgets.B.remainingWei;
  const bEnd = accountingEnd.challengeBudgets.B.remainingWei;
  const bSpent = bStart !== null && bEnd !== null ? BigInt(bStart) - BigInt(bEnd) : null;
  const bControlReserved = cases['b-control']?.inspection?.quotaDeltaWei ?? null;

  const aStart = accountingStart.challengeBudgets.A.remainingWei;
  const aEnd = accountingEnd.challengeBudgets.A.remainingWei;
  const aSpent = aStart !== null && aEnd !== null ? BigInt(aStart) - BigInt(aEnd) : null;
  const aRevertReserved = cases['a-app-revert']?.inspection?.quotaDeltaWei ?? null;

  const invariants = [
    invariant(
      'b-control-clean',
      Boolean(cases['b-control']?.pass),
      cases['b-control']?.inspection?.classification ?? null
    ),
    invariant(
      'a-app-revert-sponsored',
      Boolean(cases['a-app-revert']?.pass),
      cases['a-app-revert']?.inspection?.classification ?? null
    ),
    invariant(
      'a-gas-cap-declined-without-quota',
      Boolean(cases['a-gas-cap-decline']?.pass),
      cases['a-gas-cap-decline']?.inspection?.classification ?? null
    ),
    invariant(
      'c-zero-quota-declined-without-a-or-b-quota',
      Boolean(cases['c-zero-quota-spoof']?.pass),
      cases['c-zero-quota-spoof']?.inspection?.classification ?? null
    ),
    invariant(
      'b-budget-only-spent-by-b-control',
      bSpent !== null && bControlReserved !== null && bSpent === BigInt(bControlReserved),
      { startWei: bStart, endWei: bEnd, spentWei: bSpent?.toString(), controlReservedWei: bControlReserved },
      previewOnly
    ),
    invariant(
      'a-budget-only-spent-by-approved-revert',
      aSpent !== null && aRevertReserved !== null && aSpent === BigInt(aRevertReserved),
      { startWei: aStart, endWei: aEnd, spentWei: aSpent?.toString(), revertReservedWei: aRevertReserved },
      previewOnly
    ),
    invariant(
      'c-budget-remains-zero',
      accountingEnd.challengeBudgets.C.remainingWei === '0',
      accountingEnd.challengeBudgets.C.remainingWei
    ),
    invariant(
      'current-budgets-match-saved-evidence',
      ['A', 'B', 'C'].every(
        (slot) =>
          endSnapshot.challengeBudgets[slot].remainingWei === accountingEnd.challengeBudgets[slot].remainingWei
      ),
      {
        note: historicalRun
          ? 'No quota has been spent since the recorded broadcast run.'
          : 'Current snapshot is the recorded end state.',
        current: Object.fromEntries(
          ['A', 'B', 'C'].map((slot) => [slot, endSnapshot.challengeBudgets[slot].remainingWei])
        ),
        recorded: Object.fromEntries(
          ['A', 'B', 'C'].map((slot) => [slot, accountingEnd.challengeBudgets[slot].remainingWei])
        ),
      },
      previewOnly
    ),
  ];

  const suite = {
    version: 1,
    generatedAt: new Date().toISOString(),
    chainId: config.network.chainId.toString(),
    network: config.network.name,
    sponsor: challenge,
    target: referenceApp,
    mode: previewOnly ? 'preview' : historicalRun ? 'reverify' : 'broadcast',
    broadcastCount,
    accounts: Object.fromEntries(Object.entries(accounts).map(([slot, account]) => [slot, account.address])),
    startSnapshot: accountingStart,
    endSnapshot: accountingEnd,
    observedNow: historicalRun ? { start: startSnapshot, end: endSnapshot } : null,
    cases,
    invariants,
    allPassed:
      !previewOnly &&
      invariants.every((entry) => entry.pass) &&
      Object.values(cases).every((c) => c.pass && (c.reverified ? c.reverified.matchesSaved : true)),
  };

  const suiteMode = previewOnly ? 'preview' : historicalRun ? 'reverify' : 'broadcast';
  const outputFile =
    suiteMode === 'preview'
      ? path.join(EVIDENCE, 'preflight-suite.json')
      : suiteMode === 'reverify'
        ? path.join(EVIDENCE, 'reverify.json')
        : SUITE_FILE;
  await writeFile(outputFile, toJson(suite), { mode: 0o644 });

  console.log('');
  console.log('Invariants');
  for (const entry of invariants) {
    const tag = entry.skipped ? 'SKIP' : entry.pass ? 'PASS' : 'FAIL';
    console.log(`  ${tag} ${entry.name}`);
  }
  console.log('');
  console.log(`Evidence: ${outputFile}`);
  if (suiteMode === 'preview') {
    console.log('Preview only. Add --broadcast to execute.');
  } else if (suiteMode === 'reverify') {
    console.log(`Reverified saved receipts; nothing was broadcast. All passed: ${suite.allPassed}`);
  } else {
    console.log(`All passed: ${suite.allPassed}`);
  }

  if (suiteMode !== 'preview' && !suite.allPassed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`Boundary suite failed: ${err.message}`);
  if (config.debug) console.error(err.stack);
  process.exitCode = 1;
});
