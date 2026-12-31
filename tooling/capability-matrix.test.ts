import { test, expect } from 'bun:test';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { evaluateReceipt, generateEvidencePayload, type CapabilityReceipt } from './capability-matrix';

const root = resolve(import.meta.dir, '..');

test('stale receipt cannot yield supported status (LK-12 fail-closed invariant)', () => {
  const expired: CapabilityReceipt = {
    schemaVersion: 1,
    id: 'loop:test/stale',
    version: '0.1.0',
    world: 'loop:test/stale@0.1.0',
    language: 'Rust',
    runnerProfile: 'test',
    recordedAt: '2025-01-01T00:00:00Z',
    expiresAt: '2025-02-01T00:00:00Z',
    artifactSha256: 'a'.repeat(64),
    authorityEvidence: 'Expired test',
    claimedStatus: 'supported',
    verifiedBy: 'test',
  };
  const evaluated = evaluateReceipt(expired, 'stale.json', new Date('2026-12-10T00:00:00Z'));
  expect(evaluated.stale).toBe(true);
  expect(evaluated.effectiveStatus).toBe('untested');
});

test('checked-in site/generated-evidence.json matches receipts/capability-matrix with zero drift', () => {
  const expected = JSON.stringify(generateEvidencePayload(root), null, 2) + '\n';
  const actual = readFileSync(resolve(root, 'site/generated-evidence.json'), 'utf8').replaceAll('\r\n', '\n');
  expect(actual).toBe(expected);
});

test('future and incomplete claims cannot establish current support', () => {
  const receipt = generateEvidencePayload(root).receipts.find(r => r.claimedStatus === 'supported')!;
  const before = new Date(Date.parse(receipt.recordedAt) - 1);
  expect(evaluateReceipt(receipt, 'future.json', before).effectiveStatus).toBe('untested');
  expect(() => evaluateReceipt({ ...receipt, verifiedBy: ' ' }, 'missing.json')).toThrow('verifiedBy');
  expect(() => evaluateReceipt({ ...receipt, expiresAt: receipt.recordedAt }, 'invalid.json')).toThrow('timestamps');
});

test('inspection and skipped or reordered executions fail the release check', async () => {
  const { checkExecutions } = await import('./runtime-evidence');
  const a = `sha256:${'a'.repeat(64)}` as const;
  const b = `sha256:${'b'.repeat(64)}` as const;
  const first = { digest: a, result: 'first' }, second = { digest: b, result: 'second' };
  const proof = { passed: true, compilerCalls: 3, firstArtifact: a, secondArtifact: b,
    restoredArtifact: a, failedBuildRetainedDraftAndActive: true, runtime: 'loop:cli/invoke-v1',
    recipe: a, executions: [first, second, second, first] };
  checkExecutions(proof);
  for (const executions of [[], [first, second, first], [first, second, first, second]]) {
    expect(() => checkExecutions({ ...proof, executions })).toThrow();
  }
  expect(() => checkExecutions({ ...proof, failedBuildRetainedDraftAndActive: false })).toThrow();
});
