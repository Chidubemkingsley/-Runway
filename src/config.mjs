import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULTS = Object.freeze({
  network: {
    name: 'Pharos Atlantic Testnet',
    chainId: 688689,
    rpcUrl: 'https://atlantic.dplabs-internal.com',
    explorerUrl: 'https://atlantic.pharosscan.xyz',
    nativeSymbol: 'PHRS',
    publicRpcLimits: { maxRequestsPer5Min: 500, maxPendingTxPerAccount: 64 },
  },
  contracts: {
    faucetSponsor: '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356',
    targetedSponsor: '0x78e4F60a08118F57b63f063bAC296cC38a4adA66',
    challengeSponsor: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
    sponsorRegistry: '0x6971878d08a820dcd2ac83a879752788ade4f6c5',
    referenceApp: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
  },
  gas: {
    defaultMaxFeeGwei: null,
    defaultTipGwei: '0',
    estimateBufferBps: 12000,
    fallbackGasLimit: 150000,
    estimateGasCeiling: 1000000,
    receiptTimeoutSeconds: 90,
  },
  accounts: {
    A: '0xAE78Ae7770437Fc890396C6883C1d85d3EdB8AE7',
    B: '0x8dc7557d044A94c75Fa1Bc1d9216494E56902375',
    C: '0x5B26BD0FFe9674E6434B97aC7361E41Ab2a6f633',
  },
});

/**
 * Minimal .env reader. Shell environment wins over .env, which is what CI and
 * local overrides expect. Values are never logged.
 */
export function loadDotEnv(file = path.join(ROOT, '.env')) {
  if (!existsSync(file)) return;
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function env(name) {
  const value = process.env[name];
  return value === undefined || value === '' ? null : String(value).trim();
}

function addressOr(value, fallback, label) {
  const selected = value || fallback;
  try {
    return ethers.getAddress(selected);
  } catch {
    throw new Error(`${label} is not a valid address: ${selected}`);
  }
}

function boolEnv(name, fallback = false) {
  const value = env(name);
  if (value === null) return fallback;
  return /^(1|true|yes|on)$/i.test(value);
}

export function loadConfig() {
  loadDotEnv();
  const chainId = Number(env('PHAROS_CHAIN_ID') || DEFAULTS.network.chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error('PHAROS_CHAIN_ID must be a positive integer.');
  }

  const rpcUrl = env('PHAROS_RPC_URL') || DEFAULTS.network.rpcUrl;
  const contracts = {
    faucetSponsor: addressOr(env('PHAROS_FAUCET_SPONSOR'), DEFAULTS.contracts.faucetSponsor, 'PHAROS_FAUCET_SPONSOR'),
    targetedSponsor: addressOr(env('PHAROS_TARGETED_SPONSOR'), DEFAULTS.contracts.targetedSponsor, 'PHAROS_TARGETED_SPONSOR'),
    challengeSponsor: addressOr(env('PHAROS_CHALLENGE_SPONSOR'), DEFAULTS.contracts.challengeSponsor, 'PHAROS_CHALLENGE_SPONSOR'),
    sponsorRegistry: addressOr(env('PHAROS_SPONSOR_REGISTRY'), DEFAULTS.contracts.sponsorRegistry, 'PHAROS_SPONSOR_REGISTRY'),
    referenceApp: addressOr(env('PHAROS_REFERENCE_APP'), DEFAULTS.contracts.referenceApp, 'PHAROS_REFERENCE_APP'),
  };

  const accounts = {};
  for (const slot of ['A', 'B', 'C']) {
    accounts[slot] = {
      address: addressOr(env(`PHAROS_ACCOUNT_${slot}`), DEFAULTS.accounts[slot], `PHAROS_ACCOUNT_${slot}`),
    };
  }

  const gas = {
    defaultMaxFeeGwei: env('PHAROS_MAX_FEE_GWEI') ?? DEFAULTS.gas.defaultMaxFeeGwei,
    defaultTipGwei: env('PHAROS_TIP_GWEI') ?? DEFAULTS.gas.defaultTipGwei,
    estimateBufferBps: Number(env('PHAROS_GAS_BUFFER_BPS') || DEFAULTS.gas.estimateBufferBps),
    fallbackGasLimit: BigInt(env('PHAROS_FALLBACK_GAS_LIMIT') || DEFAULTS.gas.fallbackGasLimit),
    estimateGasCeiling: BigInt(env('PHAROS_ESTIMATE_GAS_CEILING') || DEFAULTS.gas.estimateGasCeiling),
    receiptTimeoutSeconds: Number(env('PHAROS_RECEIPT_TIMEOUT_SECONDS') || DEFAULTS.gas.receiptTimeoutSeconds),
  };
  if (!Number.isFinite(gas.estimateBufferBps) || gas.estimateBufferBps < 10000) {
    throw new Error('PHAROS_GAS_BUFFER_BPS must be >= 10000 (100%).');
  }
  if (gas.fallbackGasLimit <= 0n) throw new Error('PHAROS_FALLBACK_GAS_LIMIT must be positive.');

  return {
    network: {
      ...DEFAULTS.network,
      chainId,
      rpcUrl,
      explorerUrl: env('PHAROS_EXPLORER_URL') || DEFAULTS.network.explorerUrl,
      isPublicRpc: /atlantic\.dplabs-internal\.com/i.test(rpcUrl),
    },
    contracts,
    gas,
    accounts,
    rpcIp: env('PHAROS_RPC_IP'),
    debug: boolEnv('RUNWAY_DEBUG'),
  };
}

export function loadAccount(config, slotName = 'A') {
  const slot = String(slotName).toUpperCase();
  if (!['A', 'B', 'C'].includes(slot)) {
    throw new Error(`Unknown account "${slotName}". Use A, B, or C.`);
  }
  const keyName = `PRIVATE_KEY_${slot}`;
  const raw = env(keyName);
  if (!raw) {
    throw new Error(`${keyName} is empty. Copy .env.example to .env and set ${keyName}.`);
  }
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`${keyName} must be a 32-byte hex private key.`);
  }
  const wallet = new ethers.Wallet(raw.startsWith('0x') ? raw : `0x${raw}`);
  const expected = config.accounts[slot]?.address;
  if (expected && wallet.address.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(
      `${keyName} derives ${wallet.address}, but PHAROS_ACCOUNT_${slot} expects ${expected}. Refusing to sign.`
    );
  }
  return { slot, address: wallet.address, wallet, keyName };
}

export function listAccounts(config) {
  const out = [];
  for (const slot of ['A', 'B', 'C']) {
    const keyName = `PRIVATE_KEY_${slot}`;
    const raw = env(keyName);
    let derived = null;
    let error = null;
    if (raw && /^(0x)?[0-9a-fA-F]{64}$/.test(raw)) {
      derived = new ethers.Wallet(raw.startsWith('0x') ? raw : `0x${raw}`).address;
    } else if (raw) {
      error = 'invalid key format';
    }
    out.push({
      slot,
      configuredAddress: config.accounts[slot].address,
      derivedAddress: derived,
      keyPresent: Boolean(raw),
      mismatch: Boolean(derived && derived.toLowerCase() !== config.accounts[slot].address.toLowerCase()),
      error,
    });
  }
  return out;
}

export function explorerTx(config, hash) {
  return `${config.network.explorerUrl.replace(/\/$/, '')}/tx/${hash}`;
}

export function explorerAddress(config, address) {
  return `${config.network.explorerUrl.replace(/\/$/, '')}/address/${address}`;
}
