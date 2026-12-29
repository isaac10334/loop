/** Inert, self-contained contract records. Resolution checks exact bytes against
 * a caller's pin. Neither a record nor its embedded documentation is a grant. */
import { createHash } from 'node:crypto';
import { strictJson } from '../../crates/loop-cli/host-tools/protocol';

export const MAX_BUNDLE = 16 * 1024 * 1024;
export const MAX_PIN = 4096;
export type Files = Record<string, string>;
export type ReleasePin = { release: string; world: string; profile: string };
export type Inputs = Omit<ReleasePin, 'release'> & {
  files: Files; dependencies: Files; resolved: unknown; generators: Files;
};
export type Release = Inputs & {
  format: 'loop-contract-release-v1';
  source: string; contract: string; bindings: string;
};

export const sha = (data: string | Uint8Array) => 'sha256:' + createHash('sha256').update(data).digest('hex');
export const utf8 = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

export function requireThat(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function ordered(value: unknown, depth = 0): unknown {
  requireThat(depth <= 64, 'E_CONTRACT_DEPTH');
  if (Array.isArray(value)) return value.map(v => ordered(v, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => [k, ordered(v, depth + 1)]));
  requireThat(value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isSafeInteger(value),
    'E_CONTRACT_VALUE');
  return value;
}

export function canonical(value: unknown): string {
  return JSON.stringify(ordered(value));
}

export function validatePath(name: string) {
  const tokens = name.split('/');
  requireThat(name.length <= 240 && tokens.length <= 16 && tokens.every(token =>
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(token) && !token.endsWith('.') &&
    !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(token)), 'E_CONTRACT_PATH: ' + name);
}

function subset(files: Files, prefix: string): Files {
  return Object.fromEntries(Object.entries(files).filter(([key]) => key.startsWith(prefix))
    .map(([key, text]) => [key.slice(prefix.length), text]));
}

/** This profile vendors each versioned WIT dependency under deps/<package-name>.
 * A transitive dependency is a separate pin in the same closed inventory. */
export function dependencyPins(files: Files, resolved: unknown): Files {
  const packages = (resolved as { packages?: { name: string }[] })?.packages;
  requireThat(Array.isArray(packages) && packages.length > 0 && packages.length <= 64, 'E_CONTRACT_PACKAGES');
  const pins: Files = {}, folders = new Set<string>();
  for (const { name } of packages.slice(0, -1)) {
    const folder = /^[a-z][a-z0-9-]*:([a-z][a-z0-9-]*)@\d+\.\d+\.\d+$/.exec(name)?.[1];
    requireThat(folder && !folders.has(folder), 'E_CONTRACT_DEPENDENCY: ambiguous or unversioned package');
    folders.add(folder);
    const input = subset(files, 'wit/deps/' + folder + '/');
    requireThat(Object.keys(input).length, 'E_CONTRACT_DEPENDENCY: missing ' + name);
    pins[name] = sha(canonical(input));
  }
  for (const path of Object.keys(subset(files, 'wit/deps/'))) {
    requireThat(folders.has(path.split('/')[0]), 'E_CONTRACT_DEPENDENCY: undeclared ' + path);
  }
  return pins;
}

function validate(input: Inputs) {
  const { world, profile, generators, files, resolved, dependencies } = input;
  const name = /^([a-z][a-z0-9-]*:[a-z][a-z0-9-]*)\/([a-z][a-z0-9-]*)(@\d+\.\d+\.\d+)$/.exec(world);
  const data = resolved as { packages: {name: string; worlds: Record<string, number>}[]; worlds: {name: string; package: number}[] };
  const pkg = data?.packages?.at(-1);
  requireThat(name && pkg?.name === name[1] + name[3] && Object.hasOwn(pkg.worlds, name[2]), 'E_CONTRACT_WORLD');
  const selected = data.worlds[pkg.worlds[name[2]]];
  requireThat(selected?.name === name[2] && selected.package === data.packages.length - 1, 'E_CONTRACT_WORLD');
  requireThat(typeof profile === 'string' && /^[a-z][a-z0-9.-]*@\d+(?:\.\d+)*$/.test(profile), 'E_CONTRACT_PROFILE');
  for (const id of ['parser', 'rust', 'typescript', 'moonbit']) {
    requireThat(typeof generators[id] === 'string' && generators[id].includes('@'), 'E_CONTRACT_GENERATOR');
  }
  const paths = Object.keys(files);
  requireThat(paths.length + Number(!Object.hasOwn(files, 'generated/receipt.json')) <= 512, 'E_CONTRACT_FILE_COUNT');
  const folded = new Map<string, string>();
  for (const path of paths) {
    validatePath(path);
    requireThat(typeof files[path] === 'string' && Buffer.byteLength(files[path]) <= 2 * 1024 * 1024 &&
      /^(?:wit\/(?:deps\/[a-z0-9-]+\/)?[a-zA-Z0-9_.-]+\.wit|generated\/(?:(?:rust|typescript|moonbit)\/.+|receipt\.json)|effects\.md|vectors\.json)$/.test(path),
      'E_CONTRACT_FILE: ' + path);
    const tokens = path.split('/');
    for (let i = 1; i <= tokens.length; i++) {
      const prefix = tokens.slice(0, i).join('/');
      const entry = prefix + (i === tokens.length ? '' : '/');
      const prior = folded.get(prefix.toLowerCase());
      requireThat(!prior || prior === entry, 'E_CONTRACT_PATH: ambiguous ' + path);
      folded.set(prefix.toLowerCase(), entry);
    }
  }
  requireThat(paths.some(k => /^wit\/[^/]+\.wit$/.test(k)) && files['effects.md']?.trim(), 'E_CONTRACT_SOURCE');
  requireThat(files['generated/rust/' + name[2] + '.rs'] && files['generated/typescript/' + name[2] + '.d.ts'] &&
    files['generated/moonbit/moon.mod'], 'E_CONTRACT_BINDINGS');
  const vectors = strictJson(files['vectors.json']);
  requireThat(vectors.version === 1 && Array.isArray(vectors.cases) && vectors.cases.length > 0 &&
    vectors.cases.length <= 128, 'E_CONTRACT_VECTORS');
  requireThat(canonical(dependencies) === canonical(dependencyPins(files, resolved)), 'E_CONTRACT_DEPENDENCY: stale pin');
}

/** Only the authoring path verifies the generator output by regeneration.
 * Offline import checks the resulting immutable record, never running code. */
export function packageRelease({ world, profile, generators, files, dependencies, resolved }: Inputs) {
  const input = { world, profile, generators, files, dependencies, resolved };
  validate(input);
  const source = sha(canonical(subset(files, 'wit/'))), contract = sha(canonical(resolved));
  const generated = subset(files, 'generated/');
  delete generated['receipt.json'];
  const bindings = sha(canonical(generated));
  const receipt = canonical({ world, profile, generators, dependencies, source, contract, bindings }) + '\n';
  if (Object.hasOwn(files, 'generated/receipt.json')) {
    requireThat(files['generated/receipt.json'] === receipt, 'E_CONTRACT_STALE_BINDINGS');
  }
  const record: Release = { format: 'loop-contract-release-v1', ...input,
    source, contract, bindings, files: { ...files, 'generated/receipt.json': receipt } };
  const bytes = new TextEncoder().encode(canonical(record));
  requireThat(bytes.length <= MAX_BUNDLE, 'E_CONTRACT_SIZE');
  const pin = { world, profile, release: sha(bytes) };
  requireThat(Buffer.byteLength(canonical(pin) + '\n') <= MAX_PIN, 'E_CONTRACT_PIN_SIZE');
  return { bytes, pin };
}

export function decodeRelease(bytes: Uint8Array, expected: ReleasePin): Release {
  requireThat(bytes.byteLength <= MAX_BUNDLE && sha(bytes) === expected.release, 'E_CONTRACT_DIGEST');
  const text = utf8(bytes);
  const release: Release = JSON.parse(text);
  requireThat(release.world === expected.world && release.profile === expected.profile, 'E_CONTRACT_SKEW');
  // Exact canonical byte equality also rejects duplicate keys, unknown fields,
  // drift in a derived digest and ambiguous transport encodings.
  const encoded = packageRelease(release);
  requireThat(utf8(encoded.bytes) === text, 'E_CONTRACT_RECORD');
  return release;
}
