#!/usr/bin/env node
/**
 * Secret scanner for the Runway repository.
 *
 * Scans the files git would commit (tracked + untracked, minus ignored files)
 * for private keys, mnemonics, PEM blocks, and filled-in secret assignments.
 * It never prints a full secret: matches are redacted in the report.
 *
 * Usage:
 *   node scripts/scan-secrets.mjs
 *   node scripts/scan-secrets.mjs --json
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.pdf', '.zip', '.gz', '.tgz', '.woff', '.woff2', '.ttf', '.eot',
]);

const PLACEHOLDER = /^(?:|0x?|your[_-].*|<.*>|\$\{.*\}|process\.env\..*|example|changeme|replace[_-]?me|x{4,}|\.{3,})$/i;

function redact(value) {
  const text = String(value);
  if (text.length <= 8) return '[REDACTED]';
  return `${text.slice(0, 4)}…${text.slice(-4)}`;
}

/**
 * Pure text scanner, exported for tests. Returns findings without secrets.
 */
export function scanText(text, file = '<memory>') {
  const findings = [];
  const push = (kind, line, match, value) => {
    findings.push({
      file,
      line,
      kind,
      match: String(match).replace(value, redact(value)),
      valueLength: String(value).length,
    });
  };

  const lines = String(text).split(/\r?\n/);
  const privateKey =
    /\b(PRIVATE_KEY[A-Z0-9_]*|WALLET_KEY|SIGNING_KEY|DEPLOYER_KEY)\b\s*[:=]\s*['"]?((?:0x)?[0-9a-fA-F]{64})['"]?/;
  const mnemonic = /\b(MNEMONIC|SEED_PHRASE|RECOVERY_PHRASE)\b\s*[:=]\s*['"]([a-z]+(?:\s+[a-z]+){11,23})['"]/i;
  const pem = /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/;
  const generic =
    /\b(API_KEY|API_SECRET|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PASSWORD)\b\s*[:=]\s*['"]?([^\s'"#`]{12,})/;

  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    let match = privateKey.exec(line);
    if (match) push('private-key', lineNumber, match[0], match[2]);

    match = mnemonic.exec(line);
    if (match) push('mnemonic', lineNumber, match[0], match[2]);

    match = pem.exec(line);
    if (match) push('pem-private-key', lineNumber, match[0], match[0]);

    match = generic.exec(line);
    if (match && !PLACEHOLDER.test(match[2]) && !/process\.env/i.test(match[2])) {
      push('secret-assignment', lineNumber, match[0], match[2]);
    }
  });

  return findings;
}

export function listCommittableFiles(root = ROOT) {
  try {
    const output = execFileSync('git', ['ls-files', '-z', '-co', '--exclude-standard'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    return output.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

function looksBinary(buffer) {
  return buffer.subarray(0, 8192).includes(0);
}

export function scanRepository(root = ROOT) {
  const findings = [];
  const files = listCommittableFiles(root);
  for (const relative of files) {
    const absolute = path.join(root, relative);
    const extension = path.extname(relative).toLowerCase();
    if (BINARY_EXTENSIONS.has(extension)) continue;
    if (/(^|\/)\.env(\.|$)/.test(relative) && !relative.endsWith('.env.example')) {
      findings.push({
        file: relative,
        line: 1,
        kind: 'env-file-would-be-committed',
        match: relative,
        valueLength: 0,
      });
      continue;
    }
    if (/\.(pem|key|p12|pfx)$/i.test(relative)) {
      findings.push({
        file: relative,
        line: 1,
        kind: 'key-file-would-be-committed',
        match: relative,
        valueLength: 0,
      });
      continue;
    }
    let buffer;
    try {
      buffer = readFileSync(absolute);
    } catch {
      continue;
    }
    if (looksBinary(buffer)) continue;
    findings.push(...scanText(buffer.toString('utf8'), relative));
  }
  return { scanned: files.length, findings };
}

async function main() {
  const json = process.argv.includes('--json');
  const result = scanRepository();
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.findings.length === 0) {
    console.log(`Secret scan clean: ${result.scanned} committable file(s) scanned.`);
  } else {
    console.error(`Secret scan FAILED: ${result.findings.length} finding(s) in ${result.scanned} file(s).`);
    for (const finding of result.findings) {
      console.error(`  ${finding.file}:${finding.line} ${finding.kind} ${finding.match}`);
    }
    console.error('Remove the secret, rotate it, and rewrite history if it was committed.');
  }
  if (result.findings.length > 0) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main();
}
