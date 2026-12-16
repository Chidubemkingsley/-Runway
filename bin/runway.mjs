#!/usr/bin/env node
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ethers } from 'ethers';
import {
  ROOT,
  explorerAddress,
  explorerTx,
  listAccounts,
  loadAccount,
  loadConfig,
} from '../src/config.mjs';
import { RpcClient } from '../src/rpc.mjs';
import { readAccount, readNetwork, readRegistry, readSponsor, toJson, hex } from '../src/state.mjs';
import { preflight, preflightSummary } from '../src/preflight.mjs';
import { encodeCurrentPeriod, encodePing, encodeRun } from '../src/context.mjs';
import { sendSponsored } from '../src/send.mjs';
import { inspectTransaction } from '../src/classify.mjs';
import { selfCheckSponsoredCodec } from '../src/sponsored-tx.mjs';
import { formatDoctor, formatInspection, formatPreflight, phrs } from '../src/format.mjs';

const USAGE = `
Runway — preflight and audit Pharos type 0x53 sponsored transactions.

Usage:
  runway selfcheck
  runway accounts [--json]
  runway doctor [--json]
  runway plan  --account B [--sponsor challenge] [--method run --arg 1] [--json]
  runway send  --account B [--sponsor challenge] [--method run --arg 1] --broadcast [--force] [--json]
  runway inspect <txHash> [--json]
  runway monitor [--sponsor challenge|faucet|targeted|<address>] [--account A|B|C] [--json]
  runway verify [--preview | --broadcast] [--force] [--fresh]

Options:
  --account A|B|C          Sender slot (default B for plan/send).
  --sponsor name|address   challenge (default), faucet, targeted, or an address.
  --to address             Target contract. Defaults to ReferenceApp or FaucetSponsor.
  --method name            run, ping, currentPeriod, raw.
  --arg value              Argument for run(uint256), default 1.
  --calldata hex           Raw calldata. Overrides --method.
  --value wei              Native value in wei or 0x hex (default 0).
  --gas-limit number       Explicit gas limit. Default: estimate + buffer.
  --max-fee-gwei number    Explicit maxFeePerGas. Default: current block base fee.
  --tip-gwei number        Priority fee (default 0).
  --payer-data hex         Opaque payerData bytes (default 0x).
  --broadcast              Actually submit. Without it, send is a dry run.
  --force                  Sign even when preflight blocks. Only for boundary evidence.
  --json                   Machine-readable output.
  --label text             Label stored in the journal.
`;

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      opts._.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const rawKey = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const key = rawKey.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
    if (inline !== undefined) {
      opts[key] = inline;
      continue;
    }
    if (['broadcast', 'force', 'json', 'help', 'preview', 'fresh', 'all'].includes(key)) {
      opts[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      opts[key] = true;
      continue;
    }
    opts[key] = next;
    i++;
  }
  return opts;
}

function resolveSponsor(config, value = 'challenge') {
  const normalized = String(value || 'challenge').toLowerCase();
  if (normalized === 'challenge') return config.contracts.challengeSponsor;
  if (normalized === 'faucet') return config.contracts.faucetSponsor;
  if (normalized === 'targeted') return config.contracts.targetedSponsor;
  return ethers.getAddress(value);
}

function defaultTarget(config, sponsor) {
  if (sponsor.toLowerCase() === config.contracts.referenceApp.toLowerCase()) return config.contracts.referenceApp;
  if (sponsor.toLowerCase() === config.contracts.faucetSponsor.toLowerCase()) return config.contracts.faucetSponsor;
  if (sponsor.toLowerCase() === config.contracts.targetedSponsor.toLowerCase()) return config.contracts.referenceApp;
  if (sponsor.toLowerCase() === config.contracts.challengeSponsor.toLowerCase()) return config.contracts.referenceApp;
  return null;
}

function encodeMethod(method, arg) {
  const name = String(method || '').toLowerCase();
  if (name === 'run') return encodeRun(arg ?? 1n);
  if (name === 'ping') return encodePing();
  if (name === 'currentperiod' || name === 'current-period') return encodeCurrentPeriod();
  if (name === 'raw') return '0x';
  throw new Error(`Unknown method "${method}". Use run, ping, currentPeriod, or raw with --calldata.`);
}

function parseWei(value) {
  if (value === undefined || value === null || value === '') return 0n;
  const text = String(value);
  if (/^0x[0-9a-f]+$/i.test(text)) return BigInt(text);
  return BigInt(text);
}

function printJson(value) {
  console.log(toJson(value));
}

async function commandSelfcheck() {
  const result = selfCheckSponsoredCodec(256);
  printJson(result);
}

async function commandAccounts(config) {
  const accounts = listAccounts(config);
  printJson({
    network: { name: config.network.name, chainId: config.network.chainId },
    accounts: accounts.map((account) => ({
      slot: account.slot,
      address: account.derivedAddress || account.configuredAddress,
      configuredAddress: account.configuredAddress,
      keyPresent: account.keyPresent,
      mismatch: account.mismatch,
      error: account.error,
    })),
  });
}

async function commandDoctor(config, rpc, opts) {
  const network = await readNetwork(rpc, config);
  const entries = listAccounts(config);
  const accounts = [];
  const sponsors = [];
  for (const entry of entries) {
    let address = entry.configuredAddress;
    let keyPresent = entry.keyPresent;
    if (keyPresent && !entry.mismatch) {
      try {
        address = loadAccount(config, entry.slot).address;
      } catch {
        keyPresent = false;
      }
    }
    const account = await readAccount(rpc, address);
    const sponsorState = await readSponsor(rpc, config, config.contracts.challengeSponsor, address, config.contracts.referenceApp);
    const reserve = config.gas.fallbackGasLimit * network.baseFeePerGas;
    const runwayCalls =
      sponsorState.remainingWei !== null && reserve > 0n ? (sponsorState.remainingWei / reserve).toString() : null;
    accounts.push({ ...account, slot: entry.slot, keyPresent });
    sponsors.push({ slot: entry.slot, address, state: sponsorState, runwayCalls });
  }
  const registry = await readRegistry(rpc, config, config.contracts.challengeSponsor);
  const report = { config, network, accounts, sponsors, registry };
  if (opts.json) {
    printJson({
      network,
      accounts: accounts.map((account) => ({
        slot: account.slot,
        address: account.address,
        balanceWei: account.balanceWei.toString(),
        balancePhrs: account.balancePhrs,
        latestNonce: account.latestNonce.toString(),
        activated: account.activated,
        keyPresent: account.keyPresent,
      })),
      challengeSponsor: sponsors.map((entry) => ({
        slot: entry.slot,
        address: entry.address,
        granted: entry.state.granted,
        remainingWei: entry.state.remainingWei?.toString() ?? null,
        remainingPhrs: entry.state.remainingWei === null ? null : ethers.formatEther(entry.state.remainingWei),
        fullCallsAtFallbackGas: entry.runwayCalls,
      })),
      registry: {
        lockedWei: registry.lockedWei?.toString() ?? null,
        lockedPhrs: registry.lockedWei === null ? null : ethers.formatEther(registry.lockedWei),
        maxGasPriceWei: registry.maxGasPriceWei?.toString() ?? null,
        withdrawalAmountWei: registry.withdrawalAmountWei?.toString() ?? null,
        paused: registry.paused,
      },
    });
  } else {
    console.log(formatDoctor({ config, network, accounts, sponsors, registry }));
  }
}

async function buildPlan(config, rpc, opts, { requireWallet = false } = {}) {
  const slot = opts.account || 'B';
  const account = loadAccount(config, slot);
  const sponsor = resolveSponsor(config, opts.sponsor || 'challenge');
  const to = opts.to ? ethers.getAddress(opts.to) : defaultTarget(config, sponsor);
  if (!to) throw new Error('This sponsor has no default target. Pass --to <address>.');
  const method = opts.method || (to.toLowerCase() === config.contracts.referenceApp.toLowerCase() ? 'run' : 'currentPeriod');
  const data = opts.calldata ? ethers.hexlify(opts.calldata) : encodeMethod(method, opts.arg);
  const plan = await preflight(rpc, config, {
    label: opts.label || null,
    sender: account.address,
    sponsor,
    to,
    value: parseWei(opts.value),
    data,
    payerData: opts.payerData ? ethers.hexlify(opts.payerData) : '0x',
    gasLimit: opts.gasLimit ? BigInt(opts.gasLimit) : null,
    maxFeeGwei: opts.maxFeeGwei ?? null,
    tipGwei: opts.tipGwei ?? null,
  });
  plan.sender.slot = slot;
  if (requireWallet) plan.wallet = account.wallet;
  return plan;
}

async function commandPlan(config, rpc, opts) {
  const plan = await buildPlan(config, rpc, opts);
  if (opts.json) {
    printJson(plan);
  } else {
    console.log(formatPreflight(plan));
  }
}

async function commandSend(config, rpc, opts) {
  const plan = await buildPlan(config, rpc, opts, { requireWallet: true });
  if (opts.json && !opts.broadcast) {
    printJson(plan);
  } else if (!opts.json) {
    console.log(formatPreflight(plan));
  }

  if (!opts.broadcast) {
    if (!opts.json) console.log('Dry run only. Add --broadcast to sign and submit.\n');
    return;
  }

  if (!plan.safeToSend && !opts.force) {
    console.error(
      `Refusing to sign: ${plan.blockers.map((b) => b.code).join(', ')}. Pass --force only for intentional boundary evidence.`
    );
    process.exitCode = 2;
    return;
  }

  const step = await sendSponsored(rpc, config, plan, {
    broadcast: true,
    force: Boolean(opts.force),
    journalFile: path.join(ROOT, 'evidence', 'journal.jsonl'),
    timeoutSeconds: opts.timeout ? Number(opts.timeout) : config.gas.receiptTimeoutSeconds,
  });

  if (opts.json) {
    printJson(step);
    return;
  }

  if (step.outcome === 'INCLUDED') {
    console.log(formatInspection(step.inspection));
    console.log(`Outcome: ${step.inspection.classification}`);
    console.log(`Tx: ${explorerTx(config, step.precomputedHash)}`);
  } else if (step.outcome === 'REJECTED_BEFORE_INCLUSION') {
    console.error(`Rejected before inclusion: ${step.rpcError?.message || 'unknown RPC error'}`);
    console.error('A pre-inclusion rejection is not a sponsor decline. No nonce was used.');
  } else if (step.outcome === 'INCONCLUSIVE_TIMEOUT') {
    console.error(step.note);
  }
}

async function commandInspect(config, rpc, opts) {
  const hash = opts._[0] || opts.hash;
  if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    throw new Error('Pass a 32-byte transaction hash: runway inspect <txHash>');
  }
  const result = await inspectTransaction(rpc, config, hash);
  if (opts.json) printJson(result);
  else console.log(formatInspection(result));
}

async function commandMonitor(config, rpc, opts) {
  const sponsor = resolveSponsor(config, opts.sponsor || 'challenge');
  const target = defaultTarget(config, sponsor) || config.contracts.referenceApp;
  const slots = opts.account ? [String(opts.account).toUpperCase()] : ['A', 'B', 'C'];
  const accounts = [];
  for (const slot of slots) {
    const address = loadAccount(config, slot).address;
    const state = await readSponsor(rpc, config, sponsor, address, target);
    accounts.push({ slot, address, state });
  }
  const registry = await readRegistry(rpc, config, sponsor);
  const block = await rpc.call('eth_blockNumber', []);
  const report = {
    capturedAt: new Date().toISOString(),
    blockNumber: BigInt(block).toString(),
    sponsor: { address: sponsor, kind: accounts[0]?.state.kind },
    registry,
    accounts,
  };
  if (opts.json) {
    printJson(report);
    return;
  }
  console.log(`\nSponsor monitor — ${sponsor} (${accounts[0]?.state.kind})`);
  console.log('='.repeat(72));
  console.log(`Block: ${report.blockNumber}`);
  console.log(`Registry locked: ${phrs(registry.lockedWei)}`);
  console.log(`Registry max gas price: ${ethers.formatUnits(registry.maxGasPriceWei ?? 0n, 'gwei')} gwei`);
  console.log(`Withdrawal pending: ${registry.withdrawalAmountWei?.toString() ?? 'n/a'} wei`);
  console.log('');
  for (const entry of accounts) {
    const state = entry.state;
    const budget = state.remainingWei ?? state.allowanceWei;
    const reserve = 150000n * 1000000000n;
    const calls = budget !== null && reserve > 0n ? (budget / reserve).toString() : 'n/a';
    console.log(`${entry.slot} ${entry.address}`);
    console.log(`  granted=${state.granted ?? 'n/a'} budget=${budget === null ? 'n/a' : phrs(budget)} full-calls@150k/1gwei=${calls}`);
    if (state.kind === 'targeted') console.log(`  target allowlisted=${state.targetedMatches}`);
  }
  console.log('');
}

function commandVerify(opts) {
  const script = path.join(ROOT, 'scripts', 'verify-boundaries.mjs');
  const result = spawnSync(process.execPath, [script, ...process.argv.slice(3)], { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}

async function main() {
  const command = process.argv[2] || 'help';
  const opts = parseArgs(process.argv.slice(3));
  if (command === 'help' || command === '--help' || opts.help) {
    console.log(USAGE);
    return;
  }
  if (command === 'selfcheck') {
    await commandSelfcheck();
    return;
  }

  const config = loadConfig();
  const rpc = new RpcClient(config);

  try {
    if (command === 'accounts') {
      await commandAccounts(config);
    } else if (command === 'doctor') {
      await commandDoctor(config, rpc, opts);
    } else if (command === 'plan' || command === 'preflight') {
      await commandPlan(config, rpc, opts);
    } else if (command === 'send') {
      await commandSend(config, rpc, opts);
    } else if (command === 'inspect') {
      await commandInspect(config, rpc, opts);
    } else if (command === 'monitor') {
      await commandMonitor(config, rpc, opts);
    } else if (command === 'verify') {
      commandVerify(opts);
    } else {
      console.error(`Unknown command "${command}".\n${USAGE}`);
      process.exitCode = 2;
    }
  } catch (err) {
    console.error(`Runway error: ${err.message}`);
    if (config.debug) console.error(err.stack);
    process.exitCode = 1;
  }
}

main();
