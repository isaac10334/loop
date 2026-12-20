import type { Build, WatPins } from '../../../tooling/cloud-compiler/contract.js';
import { ready, sha256 } from './timeline.js';

export type Policy = {
  version: 1;
  type: 'flow' | 'surface';
  rules: 1 | 2;
  component: string;
  table: number[];
};
export type Handoff = {
  version: 1;
  operation: string;
  source: string;
  sourceHash: string;
  artifact: string;
  compiler: WatPins;
  table: Policy;
};
// A 64 KiB WAT input may expand by up to six times as a JSON string.
export const maxHandoffBytes = 400 * 1024;
const utf8 = new TextEncoder();
const pin = (x: unknown) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
function exact(value: unknown, keys: string) {
  const names = keys.split(' ');
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== names.length ||
    !names.every((k) => Object.hasOwn(value, k))
  )
    throw Error('Invalid handoff fields');
}

/** The file is data, not evidence that a job exists or authority to run it.
 * Callers must match a separate build or independently pinned file first. */
export async function parseHandoff(text: string): Promise<Handoff> {
  if (text.length > maxHandoffBytes || utf8.encode(text).length > maxHandoffBytes)
    throw Error('Handoff too large');
  const h: Handoff = JSON.parse(text);
  exact(h, 'artifact compiler operation source sourceHash table version');
  exact(h.compiler, 'driver parser wasmtime');
  exact(h.table, 'component rules table type version');
  if (
    h.version !== 1 ||
    typeof h.operation !== 'string' ||
    !/^[0-9a-f]{32}$/.test(h.operation) ||
    !pin(h.sourceHash) ||
    !pin(h.artifact) ||
    ![h.compiler.driver, h.compiler.parser, h.compiler.wasmtime].every(pin) ||
    typeof h.source !== 'string' ||
    !h.source ||
    /[\r\0\ud800-\udfff]/u.test(h.source) ||
    utf8.encode(h.source).length > 65536
  )
    throw Error('Invalid build identity');
  const p = h.table;
  if (
    p.version !== 1 ||
    p.component !== h.artifact ||
    (p.rules !== 1 && p.rules !== 2) ||
    (p.type !== 'flow' && p.type !== 'surface') ||
    !Array.isArray(p.table) ||
    p.table.length !== (p.type === 'flow' ? 33 : 3) ||
    !p.table.every((v, i) => v === (p.type === 'flow' ? Number(i >= p.rules) : (i + p.rules) % 3))
  )
    throw Error('Invalid policy');
  if ((await sha256(h.source)) !== h.sourceHash) throw Error('Source mismatch');
  return h;
}

export function matches(h: Handoff, job?: Build) {
  return (
    !!job &&
    ready(job) &&
    !('profile' in job.pins) &&
    h.operation === job.id &&
    h.artifact === job.digest &&
    h.sourceHash === job.source_sha256 &&
    h.compiler.wasmtime === job.pins.wasmtime &&
    h.compiler.driver === job.pins.driver &&
    h.compiler.parser === job.pins.parser
  );
}

export function makeHandoff(job: Build, source: string, table: Policy): Handoff {
  if (!ready(job) || !job.digest || 'profile' in job.pins || table.component !== job.digest)
    throw Error('Not a checked build');
  const { wasmtime, parser, driver } = job.pins;
  return {
    version: 1,
    operation: job.id,
    source,
    sourceHash: job.source_sha256,
    artifact: job.digest,
    compiler: { wasmtime, parser, driver },
    table,
  };
}
