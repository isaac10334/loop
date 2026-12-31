// Verify a Workbench export without loading guest code. A matching digest
// detects corruption. Only an independent replay can check the reported value.
import { createHash } from 'node:crypto';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pins } from './provider.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const validSource = s => typeof s === 'string' && s.length > 0 && s.length <= 64000 && s.isWellFormed();

function exactKeys(record, keys) {
  return record && typeof record === 'object' && !Array.isArray(record)
    && Object.keys(record).length === keys.length && keys.every(key => Object.hasOwn(record, key));
}

export async function unpack(project, directory) {
  if (!exactKeys(project, ['format', 'source', 'helper', 'count', 'bindings', 'pins', 'component', 'sha256', 'value'])
      || project.format !== 'loop-validator-v1') throw Error('Invalid validator export');
  const { format, source, helper, count, bindings, component, sha256, value } = project;
  if (!validSource(source) || !validSource(helper) || !u32(count) || !u32(value)) throw Error('Invalid validator inputs or result');
  if (!isDeepStrictEqual(project.pins, pins)) throw Error('Toolchain pins differ');
  const names = ['ffi.mbt', 'contract.wit'];
  if (!exactKeys(bindings, names)
      || names.some(name => typeof bindings[name] !== 'string' || digest(bindings[name]) !== pins[name])) {
    throw Error('Invalid validator bindings');
  }
  if (typeof component !== 'string' || !component) throw Error('Missing component');
  const bytes = Buffer.from(component, 'base64');
  if (bytes.toString('base64') !== component || digest(bytes) !== sha256) throw Error('Invalid component encoding or digest');

  // Never accept an export-supplied path or merge into an existing project.
  const files = {
    'check.mbt': source,
    'helper.mbt': helper,
    'ffi.mbt': bindings['ffi.mbt'],
    'contract.wit': bindings['contract.wit'],
    'pins.json': JSON.stringify(pins, null, 2),
    'validator.wasm': bytes,
    'receipt.json': JSON.stringify({ format, count, value, sha256 }, null, 2),
  };
  await mkdir(directory, { mode: 0o700 });
  for (const [name, data] of Object.entries(files)) {
    await writeFile(join(directory, name), data, { flag: 'wx', mode: 0o600 });
  }
}

if (import.meta.main) {
  if (process.argv.length !== 4) throw Error('Usage: node unpack.mjs <export.json> <new-directory>');
  const file = await open(process.argv[2], 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 64 * 1024 * 1024) throw Error('Expected a file up to 64 MiB');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile());
    await unpack(JSON.parse(text), process.argv[3]);
  } finally { await file.close(); }
}
