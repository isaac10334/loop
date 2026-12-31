/** Evidence-backed capability matrix generator & CI drift guard (LK-12).
 * Stale, missing, or malformed receipts can NEVER yield `supported`.
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface CapabilityReceipt {
  schemaVersion: number;
  id: string;
  version: string;
  world: string;
  language: string;
  runnerProfile: string;
  recordedAt: string;
  expiresAt: string;
  artifactSha256: string;
  authorityEvidence: string;
  claimedStatus: 'supported' | 'experimental' | 'proposed' | 'unsupported' | 'untested';
  verifiedBy: string;
}

export interface EvaluatedReceipt extends CapabilityReceipt {
  effectiveStatus: 'supported' | 'experimental' | 'proposed' | 'unsupported' | 'untested';
  stale: boolean;
  sourceFile: string;
}

export function evaluateReceipt(receipt: CapabilityReceipt, sourceFile: string, now = new Date()): EvaluatedReceipt {
  if (receipt.schemaVersion !== 1) {
    throw new Error(`Unsupported receipt schemaVersion in ${sourceFile}`);
  }
  if (!/^[a-f0-9]{64}$/i.test(receipt.artifactSha256)) {
    throw new Error(`Invalid artifactSha256 in ${sourceFile}`);
  }
  for (const key of ['id', 'version', 'language', 'world', 'runnerProfile', 'verifiedBy', 'authorityEvidence'] as const) {
    if (typeof receipt[key] !== 'string' || !receipt[key].trim()) throw Error('Missing ' + key + ' in ' + sourceFile);
  }
  if (!['supported', 'experimental', 'proposed', 'unsupported', 'untested'].includes(receipt.claimedStatus)) {
    throw Error('Invalid claimedStatus in ' + sourceFile);
  }
  const expiresMs = Date.parse(receipt.expiresAt);
  const recordedMs = Date.parse(receipt.recordedAt);
  if (!Number.isFinite(now.getTime()) || !(expiresMs > recordedMs)) {
    throw new Error(`Invalid timestamps in ${sourceFile}`);
  }
  const stale = recordedMs > now.getTime() || expiresMs <= now.getTime();
  // Hard invariant (LK-12): stale or missing evidence can NEVER render as `supported`.
  const effectiveStatus = stale && receipt.claimedStatus === 'supported'
    ? 'untested'
    : receipt.claimedStatus;
  return { ...receipt, effectiveStatus, stale, sourceFile };
}

export function loadEvidenceMatrix(root: string, now = new Date()): EvaluatedReceipt[] {
  const dir = join(root, 'receipts', 'capability-matrix');
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter(f => f.endsWith('.json')).sort();
  const receipts = files.map(file => {
    const raw = JSON.parse(readFileSync(join(dir, file), 'utf8')) as CapabilityReceipt;
    return evaluateReceipt(raw, `receipts/capability-matrix/${file}`, now);
  });
  if (new Set(receipts.map(r => r.id)).size !== receipts.length) throw Error('Duplicate capability receipt');
  return receipts;
}

export function generateEvidencePayload(root: string, now = new Date()) {
  const receipts = loadEvidenceMatrix(root, now);
  return {
    format: 'loop-evidence-matrix-v1',
    receiptCount: receipts.length,
    staleCount: receipts.filter(r => r.stale).length,
    receipts,
  };
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '..');
  const [mode, cli, ...extra] = process.argv.slice(2);
  if (extra.length || (mode === '--release' ? !cli : cli || (mode && mode !== '--check'))) {
    throw Error('Usage: bun tooling/capability-matrix.ts [--check | --release <loop-binary>]');
  }
  const payload = generateEvidencePayload(root);
  const target = join(root, 'site', 'generated-evidence.json');
  const serialized = JSON.stringify(payload, null, 2) + '\n';
  if (mode) {
    if (!payload.receiptCount) throw Error('Missing capability receipts');
    if (!existsSync(target) || readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== serialized) {
      console.error('Evidence matrix drift detected! Run `bun tooling/capability-matrix.ts` to regenerate.');
      process.exit(1);
    }
    if (payload.staleCount > 0) {
      console.error(`Found ${payload.staleCount} stale capability receipt(s); refresh before marking supported.`);
      process.exit(1);
    }
    if (mode === '--release') {
      const { verifyRuntime } = await import('./runtime-evidence');
      console.log(JSON.stringify(await verifyRuntime(resolve(cli!)), null, 2));
    } else console.log(`Capability evidence matrix verified (${payload.receiptCount} fresh receipts, 0 drift).`);
  } else {
    writeFileSync(target, serialized);
    console.log(`Generated ${target} (${payload.receiptCount} receipts, ${payload.staleCount} stale).`);
  }
}
