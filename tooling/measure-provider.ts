/** Build two real, synchronous guests against a single local contract release.
 * Input scripts and compilers are trusted. Never use a project-specified tool. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { author, inventory, tools, writeTree } from './contract-release/author';
import { canonical, decodeRelease, requireThat, sha } from './contract-release/schema';

const base = resolve(import.meta.dir, '..');
const template = join(base, 'examples/measure-provider');
const digest = (file: string) => sha(readFileSync(file));
function run(cwd: string, exe: string, ...args: string[]) {
  return execFileSync(exe, args, { cwd, encoding: 'utf8', timeout: 240_000, maxBuffer: 8 << 20,
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

export async function buildPair(output: string) {
  const out = resolve(output);
  mkdirSync(out);
  const { wasmTools } = tools();
  const project = join(out, 'source');
  writeTree(project, inventory(join(base, 'contracts/measure'), ['contract.json', 'wit', 'vectors.json', 'effects.md']));
  await author(project, 'generate');
  const { bytes, pin } = await author(project, 'pack');
  const record = decodeRelease(bytes, pin);
  requireThat(pin.world === 'sample:measure/provider@1.0.0' && pin.profile === 'sync-data@1', 'Unexpected guest world');
  writeFileSync(join(out, 'release.json'), bytes);
  writeFileSync(join(out, 'vectors.json'), record.files['vectors.json']);
  const rust = join(out, 'rust');
  const rustSources = inventory(join(template, 'rust'), ['Cargo.toml', 'Cargo.lock', 'src/lib.rs']);
  writeTree(rust, { ...rustSources, 'src/bindings.rs': record.files['generated/rust/provider.rs'] });
  const target = 'wasm32-unknown-unknown';
  run(rust, 'cargo', '+stable', 'build', '--locked', '--offline', '--release', '--target', target, '--target-dir', 'target');
  const rustBinary = join(out, 'rust.wasm');
  run(rust, wasmTools, 'component', 'new', join('target', target, 'release/measure_guest.wasm'), '-o', rustBinary);

  const ts = inventory(join(template, 'typescript'), ['guest.ts', 'tsconfig.json']);
  for (const [file, content] of Object.entries(ts)) writeFileSync(join(project, file), content, { flag: 'wx' });
  const tsc = join(base, 'node_modules/typescript/bin/tsc');
  const jco = join(dirname(fileURLToPath(import.meta.resolve('@bytecodealliance/jco'))), 'jco.js');
  const lock = digest(join(base, 'bun.lock'));
  const tsVersion = run(project, 'node', tsc, '--version').trim();
  run(project, 'node', tsc, '-p', 'tsconfig.json');
  const typeScriptBinary = join(out, 'typescript.wasm');
  // Disable every optional WASI feature. Host admission also checks the actual
  // outer imports rather than trusting the compiler flags.
  run(project, 'node', jco, 'componentize', 'dist/guest.js', '--wit', 'wit', '--world-name', 'provider',
    '--disable', 'all', '-o', typeScriptBinary);
  requireThat(digest(join(base, 'bun.lock')) === lock, 'Compiler lock changed');
  const wit = record.files['wit/scale.wit'];
  for (const [name, source] of [
    ['wrong', wit.replace('measure@1.0.0', 'measure@2.0.0')],
    ['clock', wit.replace('world provider {', 'world provider { import clock: func() -> u64;')],
  ]) {
    writeFileSync(join(out, name + '.wit'), source, { flag: 'wx' });
    run(out, wasmTools, 'component', 'embed', '--world', 'provider', '--dummy', name + '.wit', '-o', name + '.core.wasm');
    run(out, wasmTools, 'component', 'new', name + '.core.wasm', '-o', name + '.wasm');
  }
  const receipt = {
    format: 'loop-guest-pair-v1', pin, witSource: record.source, resolvedContract: record.contract,
    generators: record.generators, bindings: record.bindings, vectors: sha(record.files['vectors.json']),
    wasmTools: run(out, wasmTools, '--version').trim(),
    rust: { source: sha(canonical(rustSources)), compiler: run(rust, 'rustc', '+stable', '--version').trim(),
      target, lock: sha(rustSources['Cargo.lock']), sha256: digest(rustBinary) },
    typescript: { source: sha(canonical(ts)), compiler: tsVersion, lock, javascript: digest(join(project, 'dist/guest.js')),
      adapter: 'jco@1.15.2 componentize --disable all', sha256: digest(typeScriptBinary) },
  };
  writeFileSync(join(out, 'artifacts.json'), canonical(receipt) + '\n', { flag: 'wx' });
  return receipt;
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir || process.argv.length !== 3) throw Error('Supply a new output directory');
  console.log(JSON.stringify(await buildPair(dir)));
}
