import test from 'node:test';
import assert from 'node:assert/strict';
import { scanText } from '../scripts/scan-secrets.mjs';

// Build fixtures at runtime so this test file never contains a literal key.
const privateKey = `0x${'ab'.repeat(32)}`;
const txHash = `0x${'cd'.repeat(32)}`;
const words = [
  'legal', 'winner', 'thank', 'year', 'wave', 'sausage', 'worth', 'useful',
  'legal', 'winner', 'thank', 'year',
].join(' ');

test('detects a private key assignment', () => {
  const findings = scanText(`PRIVATE_KEY_A=${privateKey}`, '.env.example');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'private-key');
  assert.ok(!findings[0].match.includes('ab'.repeat(16)));
});

test('allows an empty key slot in an example env file', () => {
  assert.equal(scanText('PRIVATE_KEY_A=\nPRIVATE_KEY_B=\n', '.env.example').length, 0);
});

test('detects a mnemonic assignment', () => {
  const findings = scanText(`MNEMONIC="${words}"`, 'config.js');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'mnemonic');
});

test('does not flag transaction hashes or ABI constants', () => {
  assert.equal(scanText(`const txHash = '${txHash}';`, 'evidence.js').length, 0);
  assert.equal(scanText(`const selector = '0x1e0cf379';`, 'abi.js').length, 0);
});

test('detects a PEM private key block', () => {
  const header = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  const findings = scanText(header, 'id.pem');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'pem-private-key');
});

test('detects a filled-in generic secret but allows placeholders', () => {
  const fakeApiKey = '0123456789abcdef'.repeat(2);
  const real = scanText(`API_KEY=${fakeApiKey}`, '.env');
  assert.equal(real.length, 1);
  assert.equal(real[0].kind, 'secret-assignment');
  assert.equal(scanText('API_KEY=YOUR_API_KEY_HERE', '.env.example').length, 0);
  assert.equal(scanText('API_KEY=${API_KEY}', '.env.example').length, 0);
});
