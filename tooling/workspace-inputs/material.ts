/** The small, closed input profile shared by acquisition and replay. No network ports. */
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateSourcePath, type Digest } from '@loop-kit/workspace';

export const platform = 'wasm32-wasip2';
export const world = 'loop:inputs/provider@1.0.0';
export const providerWit = `package root:component;
world root { export loop:inputs/offset@1.0.0; }
package loop:inputs@1.0.0 { interface offset { value: func() -> u32; } }`;
export const resultWit = 'package root:component; world root { export score: func() -> u32; }';
export const manifestType = 'application/vnd.oci.image.manifest.v1+json';
export const configType = 'application/vnd.wasm.config.v0+json';
export const layerType = 'application/wasm';
export const limit = 1024 * 1024;
export const sha = (data: Uint8Array | string): Digest => `sha256:${createHash('sha256').update(data).digest('hex')}`;
export const text = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
export const isDigest = (id: string) => /^sha256:[0-9a-f]{64}$/.test(id);

// Caller grants the root, not redirections inside it. Fixtures are private, single-writer directories.
export async function material(root: string, path: string) {
  const parts = validateSourcePath(path).split('/');
  let file = root;
  for (const [index, part] of parts.entries()) {
    file = join(file, part);
    const stat = await lstat(file);
    if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.size > limit) {
      throw new Error('Expected bounded regular material without links');
    }
  }
  return readFile(file);
}

export async function scratch<T>(parent: string, run: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(parent, 'inputs-'));
  try { return await run(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

/** Only fixed argument lists against pre-provisioned tools; no shell or inherited auth environment. */
export function tool(cwd: string, executable: string, args: string[]) {
  const child = Bun.spawnSync([executable, ...args], {
    cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 20_000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd,
      GIT_CONFIG_GLOBAL: join(cwd, 'empty-config'), GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file', GIT_LITERAL_PATHSPECS: '1' },
  });
  if (!child.success) throw new Error(`${args[0]} failed: ${text(child.stderr).slice(0, 500)}`);
  return text(child.stdout);
}

interface Descriptor { mediaType: string; size: number; digest: Digest }
export function descriptors(bytes: Uint8Array) {
  const manifest = JSON.parse(text(bytes));
  if (manifest.schemaVersion !== 2 || manifest.mediaType !== manifestType ||
      !Array.isArray(manifest.layers) || manifest.layers.length !== 1) throw new Error('Expected one OCI layer');
  const check = (value: Descriptor, type: string) => {
    if (value?.mediaType !== type || !isDigest(value.digest) || !Number.isSafeInteger(value.size) ||
        value.size < 1 || value.size > limit) throw new Error('Invalid OCI descriptor');
    return value;
  };
  return { config: check(manifest.config, configType), layer: check(manifest.layers[0], layerType) };
}

export interface OciBytes { manifest: Uint8Array; config: Uint8Array; layer: Uint8Array }
export function verifyOci(bytes: OciBytes, expected: Digest) {
  if (sha(bytes.manifest) !== expected) throw new Error('OCI manifest digest mismatch');
  const refs = descriptors(bytes.manifest);
  for (const key of ['config', 'layer'] as const) {
    if (bytes[key].length !== refs[key].size || sha(bytes[key]) !== refs[key].digest) throw new Error('OCI blob mismatch');
  }
  const config = JSON.parse(text(bytes.config));
  if (config.architecture !== 'wasm' || config.os !== 'wasip2') throw new Error('Wrong platform');
  if (config.world !== world) throw new Error('Wrong provider world');
  return refs;
}

// `targets` permits extra exports. Require the entire decoded WIT surface, including version and types.
export function checkWorld(dir: string, wasm: string, file: string, expected: string) {
  tool(dir, wasm, ['validate', file]);
  const normalize = (wit: string) => wit.trim().replace(/\s+/g, ' ');
  if (normalize(tool(dir, wasm, ['component', 'wit', file])) !== normalize(expected)) throw new Error('Component WIT mismatch');
}
export async function stageProvider(dir: string, wasm: string, layer: Uint8Array) {
  if (!Buffer.from(layer.subarray(0, 8)).equals(Buffer.from([0, 97, 115, 109, 13, 0, 1, 0]))) {
    throw new Error('Expected Component binary');
  }
  await writeFile(join(dir, 'provider.wasm'), layer, { flag: 'wx' });
  checkWorld(dir, wasm, 'provider.wasm', providerWit);
}
