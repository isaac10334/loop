/**
 * Local preparation proof, not an installer. The project names a member, Git path/ref and OCI
 * world/ref. A catalog could suggest those selectors but has no role in replay or authorization.
 * Only the preparing host supplies approved local routes, ephemeral credentials and executables.
 * The lock captures the resolved commit, OCI manifest/config/layer identities, text snapshot and
 * recipe. Retain its digest separately: the lock is not signed. Replay checks the bytes again and
 * records the exact WIT, pins and built artifact digest in a receipt. No runtime grants follow.
 *
 * Run `bun tooling/workspace-inputs/proof.ts <absolute-scratch-parent>`, then use its root and
 * lock with `bun tooling/workspace-inputs/offline.ts <root> <lock> <new-output-directory>`.
 * Requires @loop-kit/workspace built and wasm-tools with compose. Only proof needs Git and Wasmtime.
 */
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createChangeRequest, createSourceSnapshot, validateSourcePath, type Digest } from '@loop-kit/workspace';
import { descriptors, isDigest, limit, material, scratch, sha, stageProvider, text, tool, world } from './material.js';
import { makeLock, readLock } from './offline.js';
export { buildOffline } from './offline.js';

export interface Project {
  member: string;
  git: { repository: string; ref: string; path: string };
  oci: { repository: string; ref: string; world: string };
}
export interface PreparePorts {
  workspace: string;
  git: { executable: string; repository: string; directory: string };
  registry: { repository: string; port: number; token: string };
  wasm: string;
}

// This adapter deliberately supports only one file:// origin and one literal loopback registry.
// No user URLs, proxy environment, redirects, credential helpers, Git checkout or tag lookup on replay.
async function gitBlob(dir: string, input: Project['git'], port: PreparePorts['git']) {
  const origin = await realpath(port.directory);
  if (!/^(?:[a-f0-9]{40}|refs\/heads\/[a-zA-Z0-9_-]+)$/.test(input.ref) || /^[/\\]{2}/.test(origin)) {
    throw new Error('Expected local Git origin and full commit or branch');
  }
  const git = (...args: string[]) => tool(dir, port.executable, args);
  git('init', '--quiet', '--template=');
  git('fetch', '--quiet', '--no-tags', '--depth=1', pathToFileURL(origin).href, input.ref);
  const commit = git('rev-parse', '--verify', 'FETCH_HEAD^{commit}').trim();
  if (!input.ref.startsWith('refs/') && commit !== input.ref) throw new Error('Git pin mismatch');
  const entry = git('ls-tree', commit, '--', input.path);
  if (!/^100(?:644|755) blob /.test(entry) || !entry.endsWith(`\t${input.path}\n`)) throw new Error('Expected Git file');
  const spec = `${commit}:${input.path}`;
  if (Number(git('cat-file', '-s', spec)) > limit) throw new Error('Git file too large');
  return { commit, data: git('cat-file', 'blob', spec) };
}

function download(port: PreparePorts['registry'], path: string) {
  return new Promise<Buffer>((accept, reject) => {
    const request = get({ hostname: '127.0.0.1', port: port.port, path: `/v2/${port.repository}/${path}`,
      agent: false, signal: AbortSignal.timeout(5000), headers: { Authorization: `Bearer ${port.token}` } }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error(`Registry HTTP ${response.statusCode}`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('error', reject);
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) response.destroy(new Error('Registry response too large'));
        else chunks.push(chunk);
      });
      response.on('end', () => accept(Buffer.concat(chunks)));
    });
    request.on('error', reject);
  });
}

/** Writes a new candidate only. No install, lock replacement, provider selection or grants. */
export async function prepareInputs(project: Project, ports: PreparePorts, output: string) {
  const { git, oci, member } = structuredClone(project);
  validateSourcePath(git.path);
  if (git.repository !== ports.git.repository || oci.repository !== ports.registry.repository ||
      ![git.repository, oci.repository].every(id => /^[a-z0-9_-]+\/[a-z0-9_-]+$/.test(id)) ||
      oci.world !== world || !(isDigest(oci.ref) || /^[a-zA-Z0-9_-]{1,128}$/.test(oci.ref))) {
    throw new Error('Unapproved source or world');
  }
  const local = text(await material(ports.workspace, member));
  const parent = dirname(resolve(output));
  const tracked = await scratch(parent, dir => gitBlob(dir, git, ports.git));
  const manifest = await download(ports.registry, `manifests/${oci.ref}`);
  const digest = sha(manifest);
  if (isDigest(oci.ref) && digest !== oci.ref) throw new Error('OCI manifest digest mismatch');
  const refs = descriptors(manifest);
  const config = await download(ports.registry, `blobs/${refs.config.digest}`);
  const layer = await download(ports.registry, `blobs/${refs.layer.digest}`);
  const pins = { member, git: { repository: git.repository, path: git.path, commit: tracked.commit },
    oci: { repository: oci.repository, digest, world } };
  const lock = await makeLock(pins, local, tracked.data, { manifest, config, layer }, ports.wasm);
  await scratch(parent, dir => stageProvider(dir, ports.wasm, layer));
  const encoded = JSON.stringify(lock);
  if (Buffer.byteLength(encoded) > limit) throw new Error('Lock too large');
  await mkdir(output);
  for (const [name, bytes] of Object.entries({ 'manifest.json': manifest, 'config.json': config,
    'provider.wasm': layer, 'lock.json': encoded })) await writeFile(join(output, name), bytes, { flag: 'wx' });
  return { root: output, lock: sha(encoded), pins };
}

interface Prepared { root: string; lock: Digest }
/** Conservative three-way file proposal. The caller, never this function, owns selection and persistence. */
export async function proposeUpdate(base: Prepared, local: string, upstream: Prepared) {
  const previous = await readLock(base.root, base.lock);
  const next = await readLock(upstream.root, upstream.lock);
  const { repository, path, commit } = previous.pins.git;
  if (next.pins.git.repository !== repository || next.pins.git.path !== path) throw new Error('Different tracked source');
  const before = previous.source.files['tracked.wat']!;
  const after = next.source.files['tracked.wat']!;
  const change = local === before ? undefined : await createChangeRequest(
    await createSourceSnapshot({ 'tracked.wat': before }), await createSourceSnapshot({ 'tracked.wat': local }),
    { repository, baseCommit: commit, files: { 'tracked.wat': path } });
  const conflict = local !== before && local !== after && after !== before;
  return { conflict, change, selected: conflict ? base : upstream, content: local === before ? after : local };
}
