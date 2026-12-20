/** Offline reproduction of an independently pinned, reviewed handoff. Tool files
 * must remain immutable throughout the run. No guest imports are provided. */
import { open } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { createPureByteComponentSession } from '@loop-kit/component-polyengine';
import { evaluate } from '../../examples/workbench/cloud/table.js';
import { prepareTranslation } from '../workbench-guests/build.js';
import { compileWat, workerPins, type CompilerTools } from './compiler.js';

import {
  parseHandoff,
  maxHandoffBytes as MAX_RECORD,
  type Handoff,
} from '../../examples/workbench/cloud/handoff.js';
const sha = (bytes: Uint8Array) => Bun.SHA256.hash(bytes, 'hex');

async function boundedRead(path: string): Promise<Uint8Array> {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_RECORD) throw Error('record');
    const data = new Uint8Array(MAX_RECORD + 1);
    let n = 0;
    while (n < data.length) {
      const { bytesRead } = await file.read(data, n, data.length - n, null);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n > MAX_RECORD) throw Error('record');
    return data.subarray(0, n);
  } finally {
    await file.close();
  }
}
async function createNew(path: string, text: string) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(text, 'utf8');
  } finally {
    await file.close();
  }
}

type Session = { call(name: string, bytes: Uint8Array): Promise<Uint8Array>; dispose(): Promise<void> };
export interface ReproduceIO {
  read(path: string): Promise<Uint8Array>;
  parse(text: string): Promise<Handoff>;
  pins(tools: CompilerTools, signal: AbortSignal): Promise<Handoff['compiler']>;
  compile: typeof compileWat;
  run(bytes: Uint8Array, signal: AbortSignal): Promise<Session>;
  write(path: string, text: string): Promise<void>;
}

/** Internal seam: the production boundary below supplies the only real runner. */
export async function reproduce(
  recordPath: string,
  expected: string,
  output: string,
  tools: CompilerTools,
  io: ReproduceIO,
  signal: AbortSignal,
) {
  if (!/^[0-9a-f]{64}$/.test(expected)) throw Error('pin');
  const bytes = await io.read(recordPath);
  if (bytes.length > MAX_RECORD || sha(bytes) !== expected) throw Error('pin');
  const record = await io.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  signal.throwIfAborted();
  if (!isDeepStrictEqual(await io.pins(tools, signal), record.compiler)) throw Error('compiler');
  const result = await io.compile(record.source, tools, signal);
  if (
    !('bytes' in result) ||
    sha(result.bytes) !== record.artifact ||
    record.table.component !== record.artifact
  )
    throw Error('artifact');
  signal.throwIfAborted();
  const guest = await io.run(result.bytes, signal);
  try {
    const actual = await evaluate(
      record.table.type,
      record.artifact,
      (input) => guest.call('invokeV1', input),
      signal,
    );
    if (!isDeepStrictEqual(actual, record.table)) throw Error('table');
  } finally {
    await guest.dispose();
  }
  signal.throwIfAborted();
  await io.write(output, JSON.stringify(record.table));
  return record.artifact;
}

export const productionIO: Omit<ReproduceIO, 'parse'> = {
  read: boundedRead,
  write: createNew,
  pins: workerPins,
  compile: compileWat,
  async run(bytes, signal) {
    const p = await prepareTranslation(bytes);
    // Also reject imports in the plan before opening the worker. PURE checks its
    // own required imports before instantiation; neither supplies host imports.
    if (p.plan.imports.length) throw Error('imports');
    return createPureByteComponentSession({
      workerUrl: new URL('../workbench-guests/worker.ts', import.meta.url),
      signal,
      exports: ['invokeV1'],
      componentBytes: bytes,
      artifact: { sha256: p.sha256, translationSha256: p.translationSha256, worldDigest: p.worldDigest },
      translation: {
        plan: p.plan,
        adapters: new Map(
          p.adapters.map(([name, data]) => [name, new Uint8Array(Buffer.from(data, 'base64'))]),
        ),
      },
      callTimeoutMs: 5000,
      maxPayloadBytes: 256,
    });
  },
};

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 3 || args.some((arg) => !arg)) throw Error('arguments');
    const tools = {
      wasmtime: process.env.LOOP_WAT_WASMTIME ?? '',
      parser: process.env.LOOP_WAT_PARSER ?? '',
      driver: process.env.LOOP_WAT_DRIVER ?? '',
    };
    const digest = await reproduce(
      args[0]!,
      args[1]!,
      args[2]!,
      tools,
      { ...productionIO, parse: parseHandoff },
      AbortSignal.timeout(60000),
    );
    console.log(`verified ${digest}`);
  } catch {
    console.error('verification failed');
    process.exitCode = 1;
  }
}
