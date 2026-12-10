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
