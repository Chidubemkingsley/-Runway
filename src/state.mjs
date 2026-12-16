import { ethers } from 'ethers';
import { registryIface, sponsorIface } from './abi.mjs';

export const quantity = (value) => BigInt(value);
export const hex = (value) => ethers.toQuantity(value);

export async function tryCall(rpc, to, iface, functionName, args = [], tag = 'latest', overrides = {}) {
  try {
    const data = iface.encodeFunctionData(functionName, args);
    const raw = await rpc.call('eth_call', [{ to, data, ...overrides }, tag]);
    return { ok: true, value: iface.decodeFunctionResult(functionName, raw) };
  } catch (err) {
    return { ok: false, error: err };
  }
}

export async function readNetwork(rpc, config) {
  const [chainIdHex, block, gasPriceHex, priorityHex] = await Promise.all([
    rpc.call('eth_chainId', []),
    rpc.call('eth_getBlockByNumber', ['latest', false]),
    rpc.call('eth_gasPrice', []),
    rpc.call('eth_maxPriorityFeePerGas', []).catch(() => '0x0'),
  ]);
  if (!block) throw new Error('RPC returned no latest block');
  const baseFeePerGas = block.baseFeePerGas ? BigInt(block.baseFeePerGas) : BigInt(gasPriceHex);
  return {
    chainId: BigInt(chainIdHex),
    blockNumber: BigInt(block.number),
    blockHash: block.hash,
    blockTimestamp: Number(BigInt(block.timestamp)),
    blockGasLimit: BigInt(block.gasLimit),
    baseFeePerGas,
    networkGasPrice: BigInt(gasPriceHex),
    networkPriorityFee: BigInt(priorityHex || '0x0'),
    gasUsed: block.gasUsed ? BigInt(block.gasUsed) : null,
  };
}

export async function readAccount(rpc, address) {
  const [balanceHex, latestNonceHex, pendingNonceHex, code] = await Promise.all([
    rpc.call('eth_getBalance', [address, 'latest']),
    rpc.call('eth_getTransactionCount', [address, 'latest']),
    rpc.call('eth_getTransactionCount', [address, 'pending']),
    rpc.call('eth_getCode', [address, 'latest']),
  ]);
  const balanceWei = BigInt(balanceHex);
  const latestNonce = BigInt(latestNonceHex);
  return {
    address: ethers.getAddress(address),
    balanceWei,
    balancePhrs: ethers.formatEther(balanceWei),
    latestNonce,
    pendingNonce: BigInt(pendingNonceHex),
    inFlight: BigInt(pendingNonceHex) - latestNonce,
    code,
    activated: latestNonce > 0n || balanceWei > 0n || code !== '0x',
  };
}

export async function readRegistry(rpc, config, sponsor) {
  const registry = config.contracts.sponsorRegistry;
  const [locked, maxGasPrice, withdrawal, delay, paused] = await Promise.all([
    tryCall(rpc, registry, registryIface, 'lockedBalanceOf', [sponsor]),
    tryCall(rpc, registry, registryIface, 'maxGasPriceOf', [sponsor]),
    tryCall(rpc, registry, registryIface, 'withdrawalOf', [sponsor]),
    tryCall(rpc, registry, registryIface, 'getWithdrawDelayBlocks', []),
    tryCall(rpc, registry, registryIface, 'paused', []),
  ]);
  const withdrawalAmount = withdrawal.ok ? withdrawal.value[0] : null;
  const withdrawalReadyBlock = withdrawal.ok ? withdrawal.value[1] : null;
  return {
    address: registry,
    lockedWei: locked.ok ? locked.value[0] : null,
    maxGasPriceWei: maxGasPrice.ok ? maxGasPrice.value[0] : null,
    withdrawalAmountWei: withdrawalAmount,
    withdrawalReadyBlock,
    withdrawDelayBlocks: delay.ok ? delay.value[0] : null,
    paused: paused.ok ? paused.value[0] : null,
    exiting: withdrawalAmount !== null && withdrawalAmount > 0n,
  };
}

export function sponsorKind(config, sponsor) {
  const value = sponsor.toLowerCase();
  if (value === config.contracts.challengeSponsor.toLowerCase()) return 'challenge';
  if (value === config.contracts.faucetSponsor.toLowerCase()) return 'faucet';
  if (value === config.contracts.targetedSponsor.toLowerCase()) return 'targeted';
  return 'custom';
}

export async function readSponsor(rpc, config, sponsor, sender, target, blockTag = 'latest') {
  const kind = sponsorKind(config, sponsor);
  const registry = await readRegistry(rpc, config, sponsor);
  const state = {
    kind,
    address: ethers.getAddress(sponsor),
    registry,
    paused: null,
    allowedTarget: null,
    allowedSelector: null,
    maxGasLimitPerTx: null,
    remainingWei: null,
    granted: null,
    allowanceWei: null,
    periodId: null,
    periodSeconds: null,
    targetedAllowed: null,
    lockedBalanceWei: null,
    vault: null,
  };

  if (kind === 'challenge') {
    const [paused, allowedTarget, allowedSelector, maxGas, remaining, granted, vault, locked] = await Promise.all([
      tryCall(rpc, sponsor, sponsorIface, 'paused', [], blockTag),
      tryCall(rpc, sponsor, sponsorIface, 'allowedTarget', [], blockTag),
      tryCall(rpc, sponsor, sponsorIface, 'allowedSelector', [], blockTag),
      tryCall(rpc, sponsor, sponsorIface, 'maxGasLimitPerTx', [], blockTag),
      tryCall(rpc, sponsor, sponsorIface, 'remainingBudgetWei', [sender], blockTag),
      tryCall(rpc, sponsor, sponsorIface, 'granted', [sender], blockTag),
      tryCall(rpc, sponsor, sponsorIface, 'vaultStatus', [], blockTag),
      tryCall(rpc, sponsor, sponsorIface, 'lockedBalance', [], blockTag),
    ]);
    state.paused = paused.ok ? paused.value[0] : null;
    state.allowedTarget = allowedTarget.ok ? ethers.getAddress(allowedTarget.value[0]) : null;
    state.allowedSelector = allowedSelector.ok ? allowedSelector.value[0] : null;
    state.maxGasLimitPerTx = maxGas.ok ? maxGas.value[0] : null;
    state.remainingWei = remaining.ok ? remaining.value[0] : null;
    state.granted = granted.ok ? granted.value[0] : null;
    state.lockedBalanceWei = locked.ok ? locked.value[0] : null;
    if (vault.ok) {
      state.vault = {
        lockedWei: vault.value[0],
        maxGasPriceWei: vault.value[1],
        pendingExitWei: vault.value[2],
        exitReadyBlock: vault.value[3],
      };
    }
  } else if (kind === 'faucet') {
    const [allowance, period, periodSeconds, locked] = await Promise.all([
      tryCall(rpc, sponsor, sponsorIface, 'allowanceOf', [sender], blockTag),
      tryCall(rpc, sponsor, sponsorIface, 'currentPeriod', [], blockTag),
      tryCall(rpc, sponsor, sponsorIface, 'periodSeconds', [], blockTag),
      tryCall(rpc, sponsor, sponsorIface, 'lockedBalance', [], blockTag),
    ]);
    if (allowance.ok) {
      state.allowanceWei = allowance.value[0];
      state.periodId = allowance.value[1];
    }
    state.periodSeconds = periodSeconds.ok ? periodSeconds.value[0] : null;
    state.currentPeriod = period.ok ? period.value[0] : null;
    state.lockedBalanceWei = locked.ok ? locked.value[0] : null;
  } else if (kind === 'targeted') {
    const [allowed, locked] = await Promise.all([
      tryCall(rpc, sponsor, sponsorIface, 'sponsoredTarget', [target], blockTag),
      tryCall(rpc, sponsor, sponsorIface, 'lockedBalance', [], blockTag),
    ]);
    state.targetedAllowed = allowed.ok ? ethers.getAddress(allowed.value[0]) : null;
    state.lockedBalanceWei = locked.ok ? locked.value[0] : null;
    state.targetedMatches = Boolean(
      state.targetedAllowed && target && state.targetedAllowed.toLowerCase() === target.toLowerCase()
    );
  } else {
    const locked = await tryCall(rpc, sponsor, sponsorIface, 'lockedBalance', [], blockTag);
    state.lockedBalanceWei = locked.ok ? locked.value[0] : null;
  }

  return state;
}

export async function captureSnapshot(rpc, config, { sender, sponsor, target }) {
  const [blockNumber, account, sponsorState] = await Promise.all([
    rpc.call('eth_blockNumber', []),
    readAccount(rpc, sender),
    readSponsor(rpc, config, sponsor, sender, target),
  ]);
  return {
    capturedAt: new Date().toISOString(),
    blockNumber: BigInt(blockNumber),
    sender: account,
    sponsor: sponsorState,
  };
}

export function toJson(value) {
  return JSON.stringify(
    value,
    (_, v) => (typeof v === 'bigint' ? v.toString() : v),
    2
  );
}

export function fromJson(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(fromJson);
  if (typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = fromJson(child);
    return out;
  }
  if (typeof value === 'string' && /^-?\d+n?$/.test(value) && Number.isSafeInteger(Number(value))) {
    return value.endsWith('n') ? BigInt(value.slice(0, -1)) : Number(value);
  }
  return value;
}
