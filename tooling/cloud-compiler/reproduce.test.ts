import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { productionIO, reproduce, type ReproduceIO } from './reproduce.js';
import { parseHandoff } from '../../examples/workbench/cloud/handoff.js';
import { sha256 } from '../../examples/workbench/cloud/timeline.js';
import { readFileSync } from 'node:fs';

// The browser selects this exact LF snapshot for the recovery preset. A change
// to the fixture needs a fresh, independently reviewed source and artifact pin.
test('recovery preset binds reviewed bytes to the full original policy and releases the runner', async () => {
  const source = readFileSync(
    new URL('../../examples/workbench/spillway/flow-original.wat', import.meta.url),
    'utf8',
  ).replaceAll('\r\n', '\n');
  const sourceHash = 'de1e39e2a668b3a24b5f63ec2000feacb8f2036fbcd65c24143de73a493ae85e';
  expect(await sha256(source)).toBe(sourceHash);
  const bytes = Uint8Array.of(1, 2, 3),
    component = Bun.SHA256.hash(bytes, 'hex');
  const compiler = { driver: 'd'.repeat(64), parser: 'e'.repeat(64), wasmtime: 'f'.repeat(64) };
  const table = {
    version: 1,
    type: 'flow',
    component,
    rules: 1,
    table: Array.from({ length: 33 }, (_, i) => Number(i !== 0)),
  };
  const record = JSON.stringify({
    version: 1,
    operation: '1'.repeat(32),
    source,
    sourceHash,
    artifact: component,
    compiler,
    table,
  });
  const digest = await sha256(record);
  let closed = 0;
  const writes: string[] = [];
  const io: ReproduceIO = {
    parse: parseHandoff,
    read: async () => new TextEncoder().encode(record),
    pins: async () => compiler,
    compile: async (code) => {
      expect(code).toBe(source);
      return { bytes };
    },
    write: async (_, text) => {
      writes.push(text);
    },
    run: async () => ({
      dispose: async () => {
        closed++;
      },
      call: async (_, input) =>
        input.length === 2 && input[0] === 1 && input[1]! < 33
          ? Uint8Array.of(1, Number(input[1]! > 0))
          : new Uint8Array(),
    }),
  };
  const go = (overrides: Partial<ReproduceIO>, expected = digest) =>
    reproduce('file', expected, 'out', tools, { ...io, ...overrides }, new AbortController().signal);
  await expect(go({}, '0'.repeat(64))).rejects.toThrow('pin');
  await expect(go({ pins: async () => ({ ...compiler, parser: compiler.driver }) })).rejects.toThrow(
    'compiler',
  );
  await expect(go({ compile: async () => ({ bytes: Uint8Array.of(0) }) })).rejects.toThrow('artifact');
  await expect(
    go({
      run: async () => ({
        dispose: async () => {
          closed++;
        },
        call: async () => new Uint8Array(),
      }),
    }),
  ).rejects.toThrow('Invalid flow');
  expect(closed).toBe(1);
  expect(writes).toEqual([]);
  expect(await go({})).toBe(component);
  expect(closed).toBe(2);
  expect(writes.map((t) => JSON.parse(t))).toEqual([table]);
});

const tools = { wasmtime: '', parser: '', driver: '' };

test.skipIf(process.env.LOOP_WAT_TEST !== '1')(
  'restore the browser-authored original flow with the installed worker, without a service',
  async () => {
    const source = readFileSync(
      new URL('../../examples/workbench/spillway/flow-original.wat', import.meta.url),
      'utf8',
    ).replaceAll('\r\n', '\n');
    const paths = {
      wasmtime: process.env.LOOP_WAT_WASMTIME!,
      driver: process.env.LOOP_WAT_DRIVER!,
      parser: process.env.LOOP_WAT_PARSER!,
    };
    const signal = AbortSignal.timeout(45000),
      compiler = await productionIO.pins(paths, signal);
    const component = 'e85b51c726dcfd659130ab06e956c49e143e6d4ca867ad9cbd893f10cd3f0ed2';
    const table = {
      version: 1,
      type: 'flow',
      rules: 1,
      component,
      table: Array.from({ length: 33 }, (_, i) => Number(i > 0)),
    };
    const text = JSON.stringify({
      version: 1,
      operation: 'f'.repeat(32),
      source,
      sourceHash: await sha256(source),
      artifact: component,
      compiler,
      table,
    });
    const outputs: string[] = [];
    const result = await reproduce(
      'fixture',
      await sha256(text),
      'output',
      paths,
      {
        ...productionIO,
        parse: parseHandoff,
        read: async () => new TextEncoder().encode(text),
        write: async (_, value) => {
          outputs.push(value);
        },
      },
      signal,
    );
    expect(result).toBe(component);
    expect(outputs).toEqual([JSON.stringify(table)]);
  },
  50000,
);
test('rejects a bad or oversized record before parsing', async () => {
  let parsed = false;
  const io = {
    ...productionIO,
    read: async () => new Uint8Array(400 * 1024 + 1),
    parse: async () => {
      parsed = true;
      throw Error();
    },
  } satisfies ReproduceIO;
  await expect(
    reproduce('private', '0'.repeat(64), 'output', tools, io, new AbortController().signal),
  ).rejects.toThrow();
  expect(parsed).toBe(false);
  await expect(
    reproduce('private', 'BAD', 'output', tools, io, new AbortController().signal),
  ).rejects.toThrow();
  expect(parsed).toBe(false);
});

test('create-new output never overwrites existing file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loop-reproduce-test-'));
  const path = join(dir, 'table.json');
  try {
    await writeFile(path, 'keep');
    await expect(productionIO.write(path, 'replace')).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe('keep');
    const fresh = join(dir, 'fresh.json');
    await productionIO.write(fresh, 'verified');
    expect(await readFile(fresh, 'utf8')).toBe('verified');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
