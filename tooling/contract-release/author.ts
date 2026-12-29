/** Author-side compilation only. Generators see a frozen copy of the WIT
 * closure, never a project entry point or an extension selected by it. */
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { strictJson } from '../../crates/loop-cli/host-tools/protocol';
import { generateWitContract } from '../wit-contracts';
import { canonical, decodeRelease, dependencyPins, type Files, MAX_BUNDLE, packageRelease, type Release, requireThat,
  sha, utf8, validatePath } from './schema';

const ROOT = resolve(import.meta.dir, '../..');
const DIALECTS = {
  rust: 'wit-bindgen@0.64.1', moonbit: 'wit-bindgen@0.64.1',
  typescript: '@bytecodealliance/jco@1.15.2', parser: 'wasm-tools@1.263.0',
};
const ORDERED_FFI = { ...DIALECTS, moonbit: 'wit-bindgen@0.64.1+ordered-ffi.1' };

// The generator emits independent extern helper declarations in hash-map
// order. Sort only those complete declarations in their existing positions.
// Preserve the bodies and every other block, including the exported function.
export function orderedFfi(source: string): string {
  const helper = /\n\/\/\/\|\nextern "wasm" fn mbt_ffi_[a-z0-9_]+\([^\n]+\n(?:#\|[^\n]*\n)+/g;
  const declarations = Array.from(source.matchAll(helper), match => match[0]).sort();
  let next = 0;
  return source.replace(helper, () => declarations[next++]);
}

/** The prepared Windows generator profile checks every executable against
 * the existing repository pins. No download, PATH discovery or activation. */
export function tools() {
  const cache = process.env.LOOP_MOONBIT_TOOLS;
  requireThat(cache && isAbsolute(cache), 'Set LOOP_MOONBIT_TOOLS to the prepared MoonBit cache');
  const { executables } = JSON.parse(readFileSync(join(ROOT, 'examples/moonbit-check/pins.json'), 'utf8'));
  for (const [relative, expected] of Object.entries(executables)) {
    requireThat(sha(readFileSync(join(cache, relative))) === 'sha256:' + expected, 'E_CONTRACT_TOOL: ' + relative);
  }
  return {
    moonHome: join(cache, 'moon'),
    wasmTools: join(cache, 'wasm-tools-1.263.0-x86_64-windows/wasm-tools.exe'),
    bindgen: join(cache, 'wit-bindgen-0.64.1-x86_64-windows/wit-bindgen.exe'),
  };
}

export function readBounded(file: string, limit = MAX_BUNDLE) {
  requireThat(lstatSync(file).isFile(), 'E_CONTRACT_FILE: expected regular file');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const meta = fstatSync(fd);
    requireThat(meta.isFile() && meta.nlink === 1 && meta.size <= limit, 'E_CONTRACT_FILE: linked or oversized input');
    const output = Buffer.alloc(meta.size + 1);
    let size = 0;
    while (size < output.length) {
      const n = readSync(fd, output, size, output.length - size, size);
      if (!n) break;
      size += n;
    }
    requireThat(size === meta.size, 'E_CONTRACT_FILE: input changed');
    return output.subarray(0, size);
  } finally { closeSync(fd); }
}

export function inventory(root: string, names: string[]): Files {
  const files: Files = {};
  let remaining = MAX_BUNDLE, entries = 0;
  function visit(name: string) {
    validatePath(name);
    requireThat(++entries <= 1024, 'E_CONTRACT_FILE_COUNT');
    const path = join(root, name);
    if (lstatSync(path).isDirectory()) {
      for (const item of readdirSync(path).sort()) visit(name + '/' + item);
    } else {
      const data = readBounded(path, Math.min(2 * 1024 * 1024, remaining));
      remaining -= data.length;
      files[name] = utf8(data);
    }
  }
  requireThat(lstatSync(root).isDirectory(), 'E_CONTRACT_ROOT');
  for (const name of names) visit(name);
  return files;
}

/** Write into a new, caller-owned directory. Never merge trees or overwrite. */
export function writeTree(root: string, files: Files) {
  mkdirSync(root, { mode: 0o700 });
  for (const [name, data] of Object.entries(files)) {
    validatePath(name);
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data, { flag: 'wx' });
  }
}

function run(command: string, args: string[]) {
  return execFileSync(command, args, { encoding: 'utf8', maxBuffer: MAX_BUNDLE, timeout: 30_000,
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

function parse(wit: string, wasmTools: string) {
  return JSON.parse(run(wasmTools, ['component', 'wit', '--json', wit]));
}

// The resolver returns packages in dependency order but not their source
// directories. Resolve each directory as the root of a temporary package,
// with the previously verified dependencies available. A matching set of
// names alone cannot detect two packages placed in one another's folders.
function verifiedDependencies(files: Files, resolved: unknown, wasmTools: string) {
  const pins = dependencyPins(files, resolved);
  const probe = mkdtempSync(join(tmpdir(), 'loop-wit-deps-'));
  try {
    for (const identity of Object.keys(pins)) {
      const folder = identity.split(':')[1].split('@')[0];
      const prefix = 'wit/deps/' + folder + '/';
      const paths = Object.keys(files).filter(path => path.startsWith(prefix));
      for (const path of paths) {
        writeFileSync(join(probe, path.slice(prefix.length)), files[path], { flag: 'wx' });
      }
      const actual = parse(probe, wasmTools).packages.at(-1).name;
      requireThat(actual === identity, 'E_CONTRACT_DEPENDENCY: expected ' + identity + ' in ' + prefix);
      const checked = join(probe, 'deps', folder);
      mkdirSync(checked, { recursive: true });
      for (const path of paths) {
        const name = path.slice(prefix.length);
        renameSync(join(probe, name), join(checked, name));
      }
    }
    return pins;
  } finally { rmSync(probe, { recursive: true, force: true }); }
}

export function scaffold(directory: string) {
  const template = join(ROOT, 'contracts/contract-author');
  const files = inventory(template, ['wit', 'effects.md', 'vectors.json']);
  const { wasmTools } = tools();
  const resolved = parse(join(template, 'wit'), wasmTools);
  const config = { world: 'client', profile: 'sync-resource@1', generators: DIALECTS,
    dependencies: verifiedDependencies(files, resolved, wasmTools) };
  writeTree(directory, { ...files, 'contract.json': canonical(config) + '\n' });
}

export function restore(directory: string, record: Release) {
  const world = record.world.split('/')[1].split('@')[0];
  writeTree(directory, { ...record.files, 'contract.json': canonical({ world,
    profile: record.profile, generators: record.generators, dependencies: record.dependencies }) + '\n' });
}

const roots = ['contract.json', 'wit', 'effects.md', 'vectors.json'];
export async function author(directory: string, mode: 'lint' | 'generate' | 'pack') {
  const { wasmTools, bindgen } = tools();
  const snapshot = inventory(directory, roots);
  const config = strictJson(snapshot['contract.json']);
  requireThat(canonical(Object.keys(config).sort()) === canonical(['dependencies', 'generators', 'profile', 'world']) &&
    typeof config.world === 'string' && /^[a-z][a-z0-9-]*$/.test(config.world),
    'E_CONTRACT_CONFIG: expected a named world and pinned generators');
  const requested = canonical(config.generators);
  const generators = [DIALECTS, ORDERED_FFI].find(pins => requested === canonical(pins));
  requireThat(generators, 'E_CONTRACT_CONFIG: expected pinned generators');
  const files = { ...snapshot };
  delete files['contract.json'];
  const witEntries = Object.entries(files).filter(([key]) => key.startsWith('wit/'));
  requireThat(witEntries.every(([k]) => /^wit\/(?:deps\/[a-z0-9-]+\/)?[a-zA-Z0-9_.-]+\.wit$/.test(k)),
    'E_CONTRACT_SOURCE: only flat WIT packages with vendored WIT dependencies');
  const scratch = mkdtempSync(join(tmpdir(), 'loop-contract-'));
  try {
    const wit = join(scratch, 'wit');
    writeTree(wit, Object.fromEntries(witEntries.map(([key, data]) => [key.slice(4), data])));
    const resolved = parse(wit, wasmTools);
    const dependencies = verifiedDependencies(files, resolved, wasmTools);
    requireThat(canonical(dependencies) === canonical(config.dependencies),
      'E_CONTRACT_DEPENDENCY: review the vendored WIT before changing contract.json. Observed ' + canonical(dependencies));
    const ts = await generateWitContract(wit, config.world);
    requireThat(ts.receipt.generator === DIALECTS.typescript, 'E_CONTRACT_GENERATOR');
    const generated = join(scratch, 'generated');
    for (const language of ['rust', 'moonbit']) {
      run(bindgen, [language, '--world', config.world, ...(language === 'rust' ? ['--generate-all'] : []),
        '--out-dir', join(generated, language), wit]);
    }
    const bindings = inventory(scratch, ['generated']);
    if (generators === ORDERED_FFI) {
      for (const path of Object.keys(bindings)) {
        if (path.startsWith('generated/moonbit/') && path.endsWith('/ffi.mbt')) bindings[path] = orderedFfi(bindings[path]);
      }
    }
    for (const [path, data] of Object.entries(ts.files)) bindings['generated/typescript/' + path] = utf8(data);
    const bundle = packageRelease({ world: ts.receipt.world, profile: config.profile, resolved,
      dependencies, generators, files: { ...files, ...bindings } });
    bindings['generated/receipt.json'] = decodeRelease(bundle.bytes, bundle.pin).files['generated/receipt.json'];
    requireThat(canonical(snapshot) === canonical(inventory(directory, roots)), 'E_CONTRACT_DRIFT');
    if (mode === 'generate') {
      writeTree(join(directory, 'generated'), Object.fromEntries(Object.entries(bindings)
        .map(([name, value]) => [name.slice('generated/'.length), value])));
    }
    if (mode === 'pack') {
      requireThat(canonical(inventory(directory, ['generated'])) === canonical(bindings),
        'E_CONTRACT_STALE_BINDINGS: regenerate in a fresh output directory');
    }
    return bundle;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
