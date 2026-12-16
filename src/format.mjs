import { ethers } from 'ethers';

export function phrs(wei, decimals = 8) {
  if (wei === null || wei === undefined) return 'n/a';
  const value = ethers.formatEther(wei);
  const [whole, fraction = ''] = value.split('.');
  const trimmed = fraction.slice(0, decimals).replace(/0+$/, '');
  return `${whole}${trimmed ? `.${trimmed}` : ''} PHRS`;
}

export function gwei(wei) {
  if (wei === null || wei === undefined) return 'n/a';
  return `${ethers.formatUnits(wei, 'gwei')} gwei`;
}

export function short(value, head = 10, tail = 6) {
  if (!value) return 'n/a';
  const text = String(value);
  if (text.length <= head + tail + 2) return text;
  return `${text.slice(0, head)}…${text.slice(-tail)}`;
}

function line(label, value) {
  return `${label.padEnd(22)} ${value}`;
}

export function formatPreflight(result) {
  const out = [];
  out.push('');
  out.push(`Runway preflight${result.label ? ` — ${result.label}` : ''}`);
  out.push('='.repeat(72));
  out.push(line('Network', `${result.network.name} (${result.network.chainId})`));
  out.push(line('Block', result.network.blockNumber));
  out.push(line('Sender', `${result.sender.address} (${result.sender.activated ? 'activated' : 'NOT ACTIVATED'})`));
  out.push(line('Sender balance', phrs(result.sender.balanceWei)));
  out.push(line('Sponsor', `${result.sponsor.address} [${result.sponsor.kind}]`));
  out.push(line('Call', `${result.call.selector} → ${result.call.to}`));
  out.push(line('Value', `${result.call.value} wei`));
  out.push(line('Nonce', result.recommendation.nonce));
  out.push('');
  out.push('Sponsor decision');
  out.push('-'.repeat(72));
  out.push(line('Decision', `${result.sponsor.preview.decision} (${result.sponsor.preview.approved ? 'APPROVED' : 'DECLINED'})`));
  out.push(line('Source', result.sponsor.preview.source));
  out.push(line('Upfront reserve', phrs(result.sponsor.reserveWei)));
  out.push(line('Remaining budget', result.sponsor.availablePhrs === null ? 'n/a' : `${result.sponsor.availablePhrs} PHRS`));
  out.push(line('Full calls left', result.sponsor.runwayCalls ?? 'n/a'));
  out.push('');
  out.push('Fee and gas');
  out.push('-'.repeat(72));
  out.push(line('Base fee', gwei(result.fee.baseFeePerGas)));
  out.push(line('eth_gasPrice', gwei(result.fee.networkGasPrice)));
  out.push(line('maxFeePerGas', gwei(result.fee.maxFeePerGas)));
  out.push(line('Priority fee', gwei(result.fee.maxPriorityFeePerGas)));
  out.push(line('Gas estimate', result.gas.estimatedGas ?? 'unavailable'));
  out.push(line('Gas limit', `${result.gas.gasLimit} (${result.gas.source})`));
  out.push(line('Sponsor cap', result.gas.ceilingWei));
  out.push('');
  out.push('Target simulation');
  out.push('-'.repeat(72));
  out.push(line('Plain call', result.target.wouldRevert ? `REVERTS${result.target.revert?.name ? ` (${result.target.revert.name})` : ''}` : 'succeeds'));
  out.push(line('Sponsored call', result.target.sponsoredWouldSucceed ? 'succeeds' : result.sponsor.preview.approved ? 'FAILED' : 'not run (sponsor declined)'));
  if (result.target.revert) out.push(line('Revert data', `${result.target.revert.name} ${result.target.revert.selector}`));
  out.push('');
  out.push('Verdict');
  out.push('-'.repeat(72));
  out.push(line('Risk', result.risk));
  out.push(line('Safe to sign', result.safeToSend ? 'YES' : 'NO'));
  if (result.blockers.length) {
    out.push('');
    out.push('Blockers:');
    for (const blocker of result.blockers) out.push(`  ✗ ${blocker.code}: ${blocker.message}`);
  }
  if (result.warnings.length) {
    out.push('');
    out.push('Warnings:');
    for (const warning of result.warnings) out.push(`  ! ${warning.code}: ${warning.message}`);
  }
  out.push('');
  return out.join('\n');
}

export function formatInspection(result) {
  if (!result.found) return `No receipt found for ${result.txHash}.`;
  const out = [];
  out.push('');
  out.push(`Runway inspection — ${result.txHash}`);
  out.push('='.repeat(72));
  out.push(line('Classification', result.classification));
  out.push(line('Status', `${result.statusLabel} (${result.status})`));
  out.push(line('Type', result.type));
  out.push(line('Block', `${result.blockNumber} #${result.transactionIndex}`));
  out.push(line('Sender', result.sender));
  out.push(line('Payer', result.payer ?? 'none'));
  out.push(line('To', result.to ?? 'contract creation'));
  out.push(line('Gas used / limit', `${result.gasUsed} / ${result.gasLimit ?? 'n/a'}`));
  out.push(line('Effective gas price', gwei(result.effectiveGasPrice)));
  out.push(line('Fee', phrs(result.feeWei)));
  out.push(line('Fee bearer', result.feeBearer));
  out.push(line('Sponsor approved', result.sponsorApproved === null ? 'UNKNOWN' : result.sponsorApproved ? 'YES' : 'NO'));
  out.push(line('Sender delta', result.senderDeltaWei === null ? 'n/a' : `${result.senderDeltaWei} wei (${phrs(result.senderDeltaWei)})`));
  out.push(line('Sender-paid fee', result.senderPaidFeeWei === null ? 'n/a' : `${result.senderPaidFeeWei} wei`));
  out.push(line('Quota delta', result.quotaDeltaWei === null ? 'n/a' : `${result.quotaDeltaWei} wei`));
  out.push(line('Quota log matches', result.quotaMatchesReservation ? 'yes' : 'no / n/a'));
  out.push(line('Explorer', result.explorerUrl ?? 'n/a'));
  out.push('');
  if (result.sponsorLogs.length) {
    out.push('Sponsor logs:');
    for (const log of result.sponsorLogs) {
      out.push(`  ${log.kind} payer=${log.payer} sender=${log.sender ?? 'n/a'} reserved=${log.reservedWei ?? 'n/a'} remaining=${log.remainingWei ?? 'n/a'}`);
    }
    out.push('');
  }
  if (result.note) out.push(result.note);
  out.push('');
  return out.join('\n');
}

export function formatDoctor({ config, network, accounts, sponsors, registry }) {
  const out = [];
  out.push('');
  out.push('Runway doctor');
  out.push('='.repeat(72));
  out.push(line('RPC', config.network.rpcUrl));
  out.push(line('Chain', `${network.chainId} (configured ${config.network.chainId})`));
  out.push(line('Block', network.blockNumber));
  out.push(line('Base fee', gwei(network.baseFeePerGas)));
  out.push(line('eth_gasPrice', gwei(network.networkGasPrice)));
  out.push('');
  out.push('Accounts');
  out.push('-'.repeat(72));
  for (const account of accounts) {
    out.push(
      `  ${account.slot} ${account.address} balance=${account.balancePhrs} nonce=${account.latestNonce} ${account.activated ? 'activated' : 'INACTIVE'}${account.keyPresent ? '' : ' (no key)'}`
    );
  }
  out.push('');
  out.push('ChallengeSponsor budgets');
  out.push('-'.repeat(72));
  for (const entry of sponsors) {
    const budget = entry.state.remainingWei === null ? 'n/a' : phrs(entry.state.remainingWei);
    const runway = entry.runwayCalls === null ? 'n/a' : entry.runwayCalls;
    out.push(`  ${entry.slot} granted=${entry.state.granted ?? 'n/a'} remaining=${budget} full-calls=${runway}`);
  }
  out.push('');
  out.push('SponsorRegistry');
  out.push('-'.repeat(72));
  out.push(line('Locked', phrs(registry.lockedWei)));
  out.push(line('Max gas price', gwei(registry.maxGasPriceWei)));
  out.push(line('Withdrawal', registry.withdrawalAmountWei === null ? 'n/a' : `${registry.withdrawalAmountWei} wei`));
  out.push(line('Paused', registry.paused === null ? 'n/a' : String(registry.paused)));
  out.push('');
  return out.join('\n');
}
