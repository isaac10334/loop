import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectContractDrift } from './contract-drift';

test('WIT registry detects byte drift, missing copies and untracked authorities', () => {
  const root = mkdtempSync(join(tmpdir(), 'loop-contract-drift-'));
  try {
    mkdirSync(join(root, 'contracts'));
    mkdirSync(join(root, 'consumer'));
    writeFileSync(join(root, 'contracts/source.wit'), 'package loop:test@0.1.0;\n');
    writeFileSync(join(root, 'consumer/copy.wit'), 'package loop:test@0.1.0;\n');
    writeFileSync(join(root, 'contracts/wit-registry.json'), JSON.stringify({ schemaVersion: 1, derived: [
      { source: 'contracts/source.wit', copy: 'consumer/copy.wit', reason: 'package input' },
    ] }));
    expect(inspectContractDrift(root).violations).toEqual([]);
    writeFileSync(join(root, 'consumer/copy.wit'), 'package loop:test@0.1.0;\r\n');
    expect(inspectContractDrift(root).violations[0]).toContain('WIT drift');
    rmSync(join(root, 'consumer/copy.wit'));
    expect(inspectContractDrift(root).violations[0]).toContain('Missing WIT');
    writeFileSync(join(root, 'consumer/new.wit'), 'package loop:unregistered;');
    expect(inspectContractDrift(root).violations.some(value => value.includes('Unregistered WIT'))).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
