import { ethers } from 'ethers';
import { decodeRevert, extractRevertData, sponsorIface } from './abi.mjs';
import {
  buildPaymentContext,
  contextSummary,
  decodeCheckPaymentResult,
  decodeWillPayResult,
  encodeCheckPayment,
  encodeWillPay,
} from './context.mjs';
import { readAccount, readNetwork, readSponsor, hex } from './state.mjs';
import { rpcErrorShape } from './rpc.mjs';

const gwei = (value) => {
  if (typeof value === 'bigint') return value;
  return ethers.parseUnits(String(value), 'gwei');
};

export function chooseFee(network, config, { maxFeeGwei = null, tipGwei = null } = {}) {
  const tip = gwei(tipGwei ?? config.gas.defaultTipGwei);
  const configured =
    maxFeeGwei !== null && maxFeeGwei !== undefined
      ? gwei(maxFeeGwei)
      : config.gas.defaultMaxFeeGwei !== null && config.gas.defaultMaxFeeGwei !== undefined
        ? gwei(config.gas.defaultMaxFeeGwei)
        : network.baseFeePerGas + tip;
  const floor = network.baseFeePerGas + tip;
  const maxFeePerGas = configured >= floor ? configured : floor;
  const warnings = [];
  if (maxFeePerGas > network.baseFeePerGas * 2n) {
    warnings.push({
      code: 'QUOTA_OVER_RESERVATION',
      message: `maxFeePerGas ${ethers.formatUnits(maxFeePerGas, 'gwei')} gwei is more than 2x the base fee ${ethers.formatUnits(network.baseFeePerGas, 'gwei')} gwei. Quota sponsors reserve gasLimit * maxFeePerGas, so this multiplies quota use.`,
    });
  }
  if (network.networkGasPrice > maxFeePerGas * 2n) {
    warnings.push({
      code: 'GAS_PRICE_ORACLE_HIGH',
      message: `eth_gasPrice reports ${ethers.formatUnits(network.networkGasPrice, 'gwei')} gwei while the block base fee is ${ethers.formatUnits(network.baseFeePerGas, 'gwei')} gwei. Runway uses the base fee to keep the upfront reservation small; the tx may wait if the base fee rises.`,
    });
  }
  return {
    baseFeePerGas: network.baseFeePerGas,
    networkGasPrice: network.networkGasPrice,
    maxPriorityFeePerGas: tip,
    maxFeePerGas,
    source: maxFeeGwei !== null && maxFeeGwei !== undefined ? 'explicit' : config.gas.defaultMaxFeeGwei ? 'config' : 'base-fee',
    warnings,
  };
}

function ceilBuffer(value, bps) {
  return (value * BigInt(bps) + 9999n) / 10000n;
}

export async function estimateSponsoredGas(
  rpc,
  {
    sender,
    to,
    data,
    value = 0n,
    payer,
    payerData = '0x',
    maxFeePerGas,
    maxPriorityFeePerGas = 0n,
    config,
    sponsorState,
    explicitGasLimit = null,
  }
) {
  const challengeCap = sponsorState?.kind === 'challenge' ? sponsorState.maxGasLimitPerTx : null;
  const ceiling = challengeCap ?? config.gas.estimateGasCeiling;
  const bufferBps = config.gas.estimateBufferBps;

  if (explicitGasLimit !== null && explicitGasLimit !== undefined) {
    return {
      estimatedGas: null,
      gasLimit: BigInt(explicitGasLimit),
      source: 'explicit',
      ceilingWei: ceiling,
      bufferBps,
      estimationError: null,
      estimationRevert: null,
    };
  }

  try {
    const raw = await rpc.call('eth_estimateGas', [
      {
        from: sender,
        to,
        data,
        value: hex(value),
        maxFeePerGas: hex(maxFeePerGas),
        maxPriorityFeePerGas: hex(maxPriorityFeePerGas),
        payer,
        payerData,
        gas: hex(ceiling),
      },
      'latest',
    ]);
    const estimated = BigInt(raw);
    let gasLimit = ceilBuffer(estimated, bufferBps);
    if (gasLimit < 21000n) gasLimit = 21000n;
    if (challengeCap && gasLimit > challengeCap) gasLimit = challengeCap;
    return {
      estimatedGas: estimated,
      gasLimit,
      source: 'eth_estimateGas',
      ceilingWei: ceiling,
      bufferBps,
      estimationError: null,
      estimationRevert: null,
    };
  } catch (err) {
    const revertData = extractRevertData(err);
    const estimationError = rpcErrorShape(err);
    const estimationRevert = revertData ? decodeRevert(revertData) : null;

    // The target may revert, or the sponsor may decline the node's default
    // ceiling. Estimate the target alone as a fallback, then add a willPay
    // overhead and the configured buffer.
    try {
      const raw = await rpc.call('eth_estimateGas', [
        { from: sender, to, data, value: hex(value), gas: hex(ceiling) },
        'latest',
      ]);
      const targetEstimate = BigInt(raw);
      let gasLimit = ceilBuffer(targetEstimate + 60000n, bufferBps);
      if (gasLimit < BigInt(config.gas.fallbackGasLimit)) gasLimit = BigInt(config.gas.fallbackGasLimit);
      if (challengeCap && gasLimit > challengeCap) gasLimit = challengeCap;
      return {
        estimatedGas: targetEstimate,
        gasLimit,
        source: 'target-only+willPay-overhead',
        ceilingWei: ceiling,
        bufferBps,
        estimationError,
        estimationRevert,
      };
    } catch {
      let gasLimit = BigInt(config.gas.fallbackGasLimit);
      if (challengeCap && gasLimit > challengeCap) gasLimit = challengeCap;
      return {
        estimatedGas: null,
        gasLimit,
        source: 'fallback',
        ceilingWei: ceiling,
        bufferBps,
        estimationError,
        estimationRevert,
      };
    }
  }
}

export async function previewSponsor(rpc, config, { sponsor, sponsorState, ctx, sender, maxFeePerGas }) {
  const overrides = {
    from: sender,
    gas: hex(1_000_000n),
    gasPrice: hex(maxFeePerGas),
  };
  let checkPayment = null;
  let checkPaymentError = null;
  let willPay = null;
  let willPayError = null;

  if (sponsorState?.kind === 'challenge') {
    try {
      const raw = await rpc.call('eth_call', [
        { to: sponsor, data: encodeCheckPayment(ctx), ...overrides },
        'latest',
      ]);
      checkPayment = decodeCheckPaymentResult(raw);
    } catch (err) {
      const data = extractRevertData(err);
      checkPaymentError = { ...rpcErrorShape(err), revert: data ? decodeRevert(data) : null };
    }
  }

  try {
    const raw = await rpc.call('eth_call', [
      { to: sponsor, data: encodeWillPay(ctx), ...overrides },
      'latest',
    ]);
    willPay = { returned: true, approved: decodeWillPayResult(raw), raw };
  } catch (err) {
    const data = extractRevertData(err);
    willPay = {
      returned: false,
      approved: false,
      error: { ...rpcErrorShape(err), revert: data ? decodeRevert(data) : null },
    };
    willPayError = willPay.error;
  }

  let approved = null;
  let decision = null;
  let reserveWei = null;
  let remainingWei = null;
  let source = null;
  let mismatch = false;

  if (checkPayment) {
    approved = checkPayment.approved;
    decision = checkPayment.decision;
    reserveWei = checkPayment.reserveWei;
    remainingWei = checkPayment.remainingWei;
    source = 'checkPayment';
    if (willPay && willPay.approved !== checkPayment.approved) mismatch = true;
    if (willPay && !willPay.approved && checkPayment.approved) {
      // The binding call is willPay. A disagreement usually means a direct
      // caller identity problem or a state change between calls.
      approved = false;
      source = 'willPay(binding)';
    }
  } else if (willPay) {
    approved = willPay.approved;
    decision = willPay.approved ? 'Approved' : 'Declined';
    source = 'willPay';
  }

  if (approved === null) {
    approved = false;
    decision = 'PreviewUnavailable';
    source = 'unavailable';
  }

  return {
    sponsor,
    approved,
    decision,
    reserveWei,
    remainingWei,
    source,
    mismatch,
    checkPayment,
    checkPaymentError,
    willPay,
    willPayError,
  };
}

export async function previewTarget(
  rpc,
  {
    sender,
    to,
    data,
    value = 0n,
    gasLimit,
    maxFeePerGas,
    maxPriorityFeePerGas = 0n,
    payer,
    payerData = '0x',
    sponsorApproved,
  }
) {
  const plainOverrides = { from: sender, gas: hex(gasLimit), value: hex(value) };
  const sponsoredOverrides = {
    ...plainOverrides,
    gasPrice: hex(maxFeePerGas),
    payer,
    payerData,
  };

  let plain = null;
  let sponsored = null;
  let plainError = null;
  let sponsoredError = null;

  try {
    const raw = await rpc.call('eth_call', [{ to, data, ...plainOverrides }, 'latest']);
    plain = { ok: true, raw };
  } catch (err) {
    const revertData = extractRevertData(err);
    plainError = {
      ...rpcErrorShape(err),
      revert: revertData ? decodeRevert(revertData) : null,
      revertData,
    };
    plain = { ok: false, error: plainError };
  }

  try {
    const raw = await rpc.call('eth_call', [{ to, data, ...sponsoredOverrides }, 'latest']);
    sponsored = { ok: true, raw };
  } catch (err) {
    const revertData = extractRevertData(err);
    sponsoredError = {
      ...rpcErrorShape(err),
      revert: revertData ? decodeRevert(revertData) : null,
      revertData,
    };
    sponsored = { ok: false, error: sponsoredError };
  }

  const wouldRevert = !plain.ok;
  const sponsoredWouldSucceed = sponsored.ok;
  return {
    wouldRevert,
    wouldSucceedPlain: plain.ok,
    plainResult: plain.ok ? plain.raw : null,
    revert: plainError?.revert ?? null,
    revertData: plainError?.revertData ?? null,
    plainError,
    sponsoredWouldSucceed,
    sponsoredResult: sponsored.ok ? sponsored.raw : null,
    sponsoredError,
    sponsorApproved,
    note:
      !plain.ok && sponsorApproved === false
        ? 'The target call failed, but the sponsor also declined. Fix the sponsor decision first.'
        : null,
  };
}

function sponsorReserve(sponsorState, gasLimit, maxFeePerGas) {
  if (sponsorState?.kind === 'challenge') return gasLimit * maxFeePerGas;
  if (sponsorState?.kind === 'faucet') return gasLimit * maxFeePerGas;
  return gasLimit * maxFeePerGas;
}

function addBlocker(blockers, code, message, detail = null) {
  blockers.push({ code, message, detail });
}

function addWarning(warnings, code, message, detail = null) {
  warnings.push({ code, message, detail });
}

/**
 * The main Runway decision. It rebuilds the exact PaymentContext, previews the
 * sponsor with the real maxFeePerGas, simulates the target call, computes the
 * upfront quota reservation, and refuses to sign when the transaction is
 * already known to be a decline or an avoidable application revert.
 */
export async function preflight(rpc, config, intent) {
  const network = await readNetwork(rpc, config);
  const sender = ethers.getAddress(intent.sender);
  const sponsor = ethers.getAddress(intent.sponsor);
  const to = ethers.getAddress(intent.to);
  const value = BigInt(intent.value ?? 0n);
  const data = ethers.hexlify(intent.data ?? '0x');
  const payerData = ethers.hexlify(intent.payerData ?? '0x');
  const account = await readAccount(rpc, sender);
  const sponsorState = await readSponsor(rpc, config, sponsor, sender, to);
  const fee = chooseFee(network, config, {
    maxFeeGwei: intent.maxFeeGwei,
    tipGwei: intent.tipGwei,
  });
  const gas = await estimateSponsoredGas(rpc, {
    sender,
    to,
    data,
    value,
    payer: sponsor,
    payerData,
    maxFeePerGas: fee.maxFeePerGas,
    maxPriorityFeePerGas: fee.maxPriorityFeePerGas,
    config,
    sponsorState,
    explicitGasLimit: intent.gasLimit ?? null,
  });
  const nonce = account.pendingNonce;
  const ctx = buildPaymentContext({
    chainId: config.network.chainId,
    sender,
    nonce,
    gasLimit: gas.gasLimit,
    maxFeePerGas: fee.maxFeePerGas,
    maxPriorityFeePerGas: fee.maxPriorityFeePerGas,
    baseFeePerGas: network.baseFeePerGas,
    to,
    value,
    data,
    payerData,
  });
  const sponsorPreview = await previewSponsor(rpc, config, {
    sponsor,
    sponsorState,
    ctx,
    sender,
    maxFeePerGas: fee.maxFeePerGas,
  });
  const targetPreview = await previewTarget(rpc, {
    sender,
    to,
    data,
    value,
    gasLimit: gas.gasLimit,
    maxFeePerGas: fee.maxFeePerGas,
    maxPriorityFeePerGas: fee.maxPriorityFeePerGas,
    payer: sponsor,
    payerData,
    sponsorApproved: sponsorPreview.approved,
  });

  const reserveWei = sponsorReserve(sponsorState, gas.gasLimit, fee.maxFeePerGas);
  const availableWei =
    sponsorState.kind === 'challenge'
      ? sponsorState.remainingWei
      : sponsorState.kind === 'faucet'
        ? sponsorState.allowanceWei
        : null;
  const runwayCalls =
    availableWei !== null && reserveWei > 0n ? availableWei / reserveWei : availableWei === null ? null : 0n;

  const blockers = [];
  const warnings = [...fee.warnings];

  if (network.chainId !== BigInt(config.network.chainId)) {
    addBlocker(blockers, 'WRONG_CHAIN', `RPC chain ${network.chainId} does not match ${config.network.chainId}.`);
  }
  if (!account.activated) {
    addBlocker(
      blockers,
      'ACCOUNT_NOT_ACTIVATED',
      `${sender} has no nonce, no balance, and no code. Fund or activate it first.`
    );
  }
  if (sponsorState.paused === true) {
    addBlocker(blockers, 'SPONSOR_PAUSED', 'The sponsor is paused.');
  }
  if (sponsorState.registry?.paused === true) {
    addBlocker(blockers, 'REGISTRY_PAUSED', 'SponsorRegistry is paused.');
  }
  if (sponsorState.registry?.exiting) {
    addBlocker(blockers, 'SPONSOR_EXITING', 'The sponsor has a pending registry withdrawal; it cannot sponsor.');
  }

  if (sponsorState.kind === 'challenge') {
    if (sponsorState.allowedTarget && to.toLowerCase() !== sponsorState.allowedTarget.toLowerCase()) {
      addBlocker(
        blockers,
        'WRONG_TARGET',
        `ChallengeSponsor only sponsors ${sponsorState.allowedTarget}, not ${to}.`
      );
    }
    if (sponsorState.allowedSelector && data.slice(0, 10).toLowerCase() !== sponsorState.allowedSelector.toLowerCase()) {
      addBlocker(
        blockers,
        'WRONG_SELECTOR',
        `ChallengeSponsor only sponsors selector ${sponsorState.allowedSelector}, not ${data.slice(0, 10)}.`
      );
    }
    if (value !== 0n) {
      addBlocker(blockers, 'NON_ZERO_VALUE', 'ChallengeSponsor only sponsors zero-value calls.');
    }
    if (sponsorState.maxGasLimitPerTx && gas.gasLimit > sponsorState.maxGasLimitPerTx) {
      addBlocker(
        blockers,
        'GAS_LIMIT_TOO_HIGH',
        `gasLimit ${gas.gasLimit} exceeds the sponsor cap ${sponsorState.maxGasLimitPerTx}. The sponsor will decline and the sender will pay.`
      );
    }
    if (sponsorState.remainingWei !== null && reserveWei > sponsorState.remainingWei) {
      addBlocker(
        blockers,
        'INSUFFICIENT_BUDGET',
        `The upfront reserve ${ethers.formatEther(reserveWei)} PHRS exceeds the remaining budget ${ethers.formatEther(sponsorState.remainingWei)} PHRS.`
      );
    }
    if (sponsorState.granted === false) {
      addBlocker(blockers, 'NOT_GRANTED', 'This account has never been granted a ChallengeSponsor budget.');
    }
  }

  if (sponsorState.kind === 'faucet' && sponsorState.allowanceWei !== null && reserveWei > sponsorState.allowanceWei) {
    addBlocker(
      blockers,
      'ALLOWANCE_EXHAUSTED',
      `The upfront reserve ${ethers.formatEther(reserveWei)} PHRS exceeds the FaucetSponsor allowance ${ethers.formatEther(sponsorState.allowanceWei)} PHRS.`
    );
  }

  if (sponsorState.kind === 'targeted' && sponsorState.targetedMatches === false) {
    addBlocker(blockers, 'TARGET_NOT_ALLOWLISTED', `TargetedSponsor does not allowlist ${to}.`);
  }

  if (
    sponsorState.registry?.maxGasPriceWei !== null &&
    sponsorState.registry?.maxGasPriceWei !== undefined &&
    fee.maxFeePerGas > sponsorState.registry.maxGasPriceWei
  ) {
    addBlocker(
      blockers,
      'MAX_FEE_ABOVE_SPONSOR_CAP',
      `maxFeePerGas ${ethers.formatUnits(fee.maxFeePerGas, 'gwei')} gwei exceeds the sponsor registry cap ${ethers.formatUnits(sponsorState.registry.maxGasPriceWei, 'gwei')} gwei. The RPC will reject before inclusion.`
    );
  }

  if (sponsorPreview.approved !== true) {
    addBlocker(
      blockers,
      'SPONSOR_DECLINED',
      `Sponsor preview says ${sponsorPreview.decision}. The transaction would be included with status 0x0 and the sender would pay gas.`,
      sponsorPreview
    );
  } else if (sponsorPreview.mismatch) {
    addBlocker(
      blockers,
      'WILLPAY_DISAGREES',
      'checkPayment approved but the binding willPay call did not. Do not sign until this is understood.',
      sponsorPreview
    );
  }

  if (targetPreview.wouldRevert) {
    addBlocker(
      blockers,
      'TARGET_REVERT',
      `The target call would revert${targetPreview.revert?.name ? ` with ${targetPreview.revert.name}` : ''}. An approved revert still consumes sponsor quota and the sponsor pays.`,
      targetPreview
    );
  }

  if (gas.gasLimit < 21000n) {
    addBlocker(blockers, 'GAS_LIMIT_TOO_LOW', `gasLimit ${gas.gasLimit} is below the 21,000 intrinsic minimum.`);
  }

  const declineCostWei = gas.gasLimit * fee.maxFeePerGas;
  if (account.balanceWei < declineCostWei) {
    addBlocker(
      blockers,
      'SENDER_CANNOT_COVER_DECLINE',
      `Sender balance ${ethers.formatEther(account.balanceWei)} PHRS is below the decline worst case ${ethers.formatEther(declineCostWei)} PHRS. If the sponsor declines, the sender cannot pay.`
    );
  }

  if (gas.estimatedGas && gas.gasLimit > gas.estimatedGas * 15000n / 10000n) {
    addWarning(
      warnings,
      'GAS_LIMIT_BLOAT',
      `gasLimit ${gas.gasLimit} is more than 1.5x the estimate ${gas.estimatedGas}. Quota is reserved against gasLimit, not gasUsed.`,
      { gasLimit: gas.gasLimit.toString(), estimatedGas: gas.estimatedGas.toString() }
    );
  }
  if (runwayCalls !== null && runwayCalls < 3n) {
    addWarning(
      warnings,
      'LOW_RUNWAY',
      `Only ${runwayCalls} full-size call(s) fit in the remaining budget at this gasLimit and maxFee.`
    );
  }
  if (gas.source === 'fallback') {
    addWarning(
      warnings,
      'GAS_ESTIMATE_UNAVAILABLE',
      'Gas estimation failed; Runway is using the configured fallback gas limit. This may over-reserve quota or run out of gas.'
    );
  }
  if (targetPreview.sponsoredError && sponsorPreview.approved) {
    addWarning(
      warnings,
      'SPONSORED_SIMULATION_FAILED',
      `The full sponsored eth_call failed: ${targetPreview.sponsoredError.message}. The plain target call ${targetPreview.wouldSucceedPlain ? 'succeeded' : 'also failed'}.`,
      targetPreview.sponsoredError
    );
  }

  const risk = blockers.length ? 'BLOCK' : warnings.length ? 'WARN' : 'SAFE';
  return {
    label: intent.label ?? null,
    generatedAt: new Date().toISOString(),
    network: {
      name: config.network.name,
      chainId: network.chainId.toString(),
      blockNumber: network.blockNumber.toString(),
      blockHash: network.blockHash,
      baseFeePerGas: network.baseFeePerGas.toString(),
      networkGasPrice: network.networkGasPrice.toString(),
      blockGasLimit: network.blockGasLimit.toString(),
    },
    sender: {
      address: sender,
      balanceWei: account.balanceWei.toString(),
      balancePhrs: ethers.formatEther(account.balanceWei),
      nonce: nonce.toString(),
      latestNonce: account.latestNonce.toString(),
      activated: account.activated,
    },
    sponsor: {
      address: sponsor,
      kind: sponsorState.kind,
      state: sponsorState,
      preview: sponsorPreview,
      reserveWei: reserveWei.toString(),
      reservePhrs: ethers.formatEther(reserveWei),
      availableWei: availableWei === null ? null : availableWei.toString(),
      availablePhrs: availableWei === null ? null : ethers.formatEther(availableWei),
      runwayCalls: runwayCalls === null ? null : runwayCalls.toString(),
    },
    call: {
      to,
      value: value.toString(),
      data,
      selector: data.slice(0, 10),
      payerData,
      paymentContext: contextSummary(ctx),
    },
    gas: {
      estimatedGas: gas.estimatedGas === null ? null : gas.estimatedGas.toString(),
      gasLimit: gas.gasLimit.toString(),
      source: gas.source,
      ceilingWei: gas.ceilingWei.toString(),
      bufferBps: gas.bufferBps,
      estimationError: gas.estimationError,
      estimationRevert: gas.estimationRevert,
    },
    fee: {
      baseFeePerGas: fee.baseFeePerGas.toString(),
      networkGasPrice: fee.networkGasPrice.toString(),
      maxFeePerGas: fee.maxFeePerGas.toString(),
      maxPriorityFeePerGas: fee.maxPriorityFeePerGas.toString(),
      maxFeeGwei: ethers.formatUnits(fee.maxFeePerGas, 'gwei'),
      source: fee.source,
    },
    target: targetPreview,
    risk,
    safeToSend: blockers.length === 0,
    blockers,
    warnings,
    recommendation: {
      nonce: nonce.toString(),
      gasLimit: gas.gasLimit.toString(),
      maxFeePerGas: fee.maxFeePerGas.toString(),
      maxPriorityFeePerGas: fee.maxPriorityFeePerGas.toString(),
      payer: sponsor,
      payerData,
    },
  };
}

export function preflightSummary(result) {
  return {
    label: result.label,
    risk: result.risk,
    safeToSend: result.safeToSend,
    sponsorDecision: result.sponsor.preview.decision,
    sponsorApproved: result.sponsor.preview.approved,
    targetWouldRevert: result.target.wouldRevert,
    targetRevert: result.target.revert?.name ?? null,
    gasLimit: result.gas.gasLimit,
    gasSource: result.gas.source,
    maxFeeGwei: result.fee.maxFeeGwei,
    reservePhrs: result.sponsor.reservePhrs,
    remainingPhrs: result.sponsor.availablePhrs,
    runwayCalls: result.sponsor.runwayCalls,
    blockers: result.blockers.map((b) => b.code),
    warnings: result.warnings.map((w) => w.code),
  };
}
