import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pins } from './provider.mjs';
import { unpack } from './unpack.mjs';

const bytes = Buffer.from('0061736d0d000100', 'hex');
const project = {
  format: 'loop-validator-v1', source: 'pub fn check(x : UInt) -> UInt { adjust(x) }\n',
  helper: '// Δ\nfn adjust(x : UInt) -> UInt { x }', count: 0xffffffff, value: 0xffffffff,
  bindings: {
    'ffi.mbt': await readFile(new URL('./ffi.mbt', import.meta.url), 'utf8'),
    'contract.wit': await readFile(new URL('../../contracts/checks/wit/contract.wit', import.meta.url), 'utf8'),
  },
  pins, component: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex'),
};

test('CLI writes only the source, pinned bindings and replay inputs into a new directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'validator-unpack-'));
  try {
    const input = join(root, 'project.json');
    const output = join(root, 'project');
    await writeFile(input, JSON.stringify(project));
    execFileSync('node', [fileURLToPath(new URL('./unpack.mjs', import.meta.url)), input, output]);
    assert.deepEqual((await readdir(output)).sort(),
      ['check.mbt', 'contract.wit', 'ffi.mbt', 'helper.mbt', 'pins.json', 'receipt.json', 'validator.wasm']);
    await assert.rejects(unpack({ ...project, source: 'replace' }, output), { code: 'EEXIST' });
    const text = name => readFile(join(output, name), 'utf8');
    assert.equal(await text('check.mbt'), project.source);
    assert.equal(await text('helper.mbt'), project.helper);
    for (const [name, value] of Object.entries(project.bindings)) assert.equal(await text(name), value);
    assert.deepEqual(JSON.parse(await text('pins.json')), pins);
    const { format, count, value, sha256 } = project;
    assert.deepEqual(JSON.parse(await text('receipt.json')), { format, count, value, sha256 });
    assert.deepEqual(await readFile(join(output, 'validator.wasm')), bytes);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('invalid exports fail before creating any paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'validator-deny-'));
  try {
    for (const change of [
      { format: 'other' }, { path: '../elsewhere' }, { source: '' }, { helper: 'x'.repeat(64001) },
      { source: '\ud800' }, { count: -1 }, { count: 0x100000000 }, { value: 0.5 },
      { pins: { ...pins, 'worker.mjs': 'stale' } }, { pins: { ...pins, another: 'tool' } },
      { bindings: { ...project.bindings, '../file': 'text' } },
      { bindings: { ...project.bindings, 'ffi.mbt': 'edited' } },
      { bindings: { ...project.bindings, 'contract.wit': 'edited' } },
      { component: project.component + '!' }, { sha256: '0'.repeat(64) },
    ]) await assert.rejects(unpack({ ...project, ...change }, join(root, 'project')), /Invalid|pins differ/);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
