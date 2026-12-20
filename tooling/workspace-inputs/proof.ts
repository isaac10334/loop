/** Run with Bun and an existing absolute scratch parent. Keeps only offline evidence and a tracked draft. */
import { strict as assert } from 'node:assert';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { buildOffline, prepareInputs, proposeUpdate, type PreparePorts, type Project } from './index.js';
import { configType, layerType, manifestType, scratch, sha, tool, world } from './material.js';

export function tools() {
  const git = Bun.which('git'), wasm = Bun.which('wasm-tools'), runtime = Bun.which('wasmtime');
  if (!git || !wasm || !runtime) throw new Error('Provision git, wasm-tools and wasmtime first');
  return { git, wasm, runtime };
}

export async function fixture<T>(parent: string, run: (fixture: {
  project: Project; ports: PreparePorts; move: (value: number, os?: string, name?: string) => Promise<void>;
  routes: Map<string, Buffer>;
}) => Promise<T>) {
  const { git, wasm } = tools();
  return scratch(parent, async dir => {
    const workspace = join(dir, 'project'), directory = join(dir, 'origin');
    await mkdir(workspace);
    await mkdir(join(directory, 'src'), { recursive: true });
    await writeFile(join(workspace, 'member.wat'), 'i32.const 2');
    await writeFile(join(workspace, 'unrelated'), 'excluded');
    tool(directory, git, ['init', '--initial-branch=main', '--quiet', '--template=']);
    const project: Project = { member: 'member.wat',
      git: { repository: 'example/terms', ref: 'refs/heads/main', path: 'src/add.wat' },
      oci: { repository: 'example/offset', ref: 'stable', world } };
    const routes = new Map<string, Buffer>();
    const token = crypto.randomUUID();
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
      if (request.headers.get('authorization') !== `Bearer ${token}`) return new Response(null, { status: 401 });
      const bytes = routes.get(new URL(request.url).pathname);
      return bytes ? new Response(Uint8Array.from(bytes)) : new Response(null, { status: 404 });
    } });
    async function move(value: number, os = 'wasip2', name = 'offset') {
      await writeFile(join(directory, project.git.path), `i32.const ${value}`);
      tool(directory, git, ['add', '--', project.git.path]);
      tool(directory, git, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', `term ${value}`]);
      await writeFile(join(dir, 'offset.wat'), `(component
        (core module $m (func (export "value") (result i32) i32.const ${value + 1}))
        (core instance $i (instantiate $m))
        (func $v (result u32) (canon lift (core func $i "value")))
        (instance $a (export "value" (func $v)))
        (export "loop:inputs/${name}@1.0.0" (instance $a)))`);
      tool(dir, wasm, ['parse', 'offset.wat', '-o', 'offset.wasm']);
      const prefix = `/v2/${project.oci.repository}`;
      function blob(mediaType: string, bytes: Buffer) {
        const digest = sha(bytes);
        routes.set(`${prefix}/blobs/${digest}`, bytes);
        return { mediaType, digest, size: bytes.length };
      }
      const config = blob(configType, Buffer.from(JSON.stringify({ architecture: 'wasm', os, world })));
      const layers = [blob(layerType, await readFile(join(dir, 'offset.wasm')))];
      const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: manifestType, config, layers }));
      routes.set(`${prefix}/manifests/${sha(manifest)}`, manifest);
      routes.set(`${prefix}/manifests/stable`, manifest);
    }
    try {
      await move(3);
      const ports = { workspace, git: { executable: git, repository: project.git.repository, directory }, wasm,
        registry: { repository: project.oci.repository, port: server.port!, token } };
      return await run({ project, ports, move, routes });
    } finally { await server.stop(true); }
  });
}

export async function prove(parent: string) {
  if (!isAbsolute(parent)) throw new Error('Expected an absolute scratch parent');
  const { wasm, runtime } = tools();
  const evidence = await mkdtemp(join(parent, 'roundtrip-'));
  const path = (name: string) => join(evidence, name);
  const { base, next, change } = await fixture(evidence, async ({ project, ports, move }) => {
    const initial = await prepareInputs(project, ports, join(ports.workspace, 'first'));
    await move(5);
    const next = await prepareInputs(project, ports, path('next'));
    assert.notEqual(next.pins.git.commit, initial.pins.git.commit);
    assert.notEqual(next.pins.oci.digest, initial.pins.oci.digest);
    const base = await prepareInputs({ ...project, git: { ...project.git, ref: initial.pins.git.commit },
      oci: { ...project.oci, ref: initial.pins.oci.digest } }, ports, path('base'));
    assert.equal(base.lock, initial.lock);
    assert(!JSON.stringify(base).includes(ports.registry.token));
    await writeFile(path('draft.wat'), 'i32.const 7');
    const draft = () => readFile(path('draft.wat'), 'utf8');
    const conflict = await proposeUpdate(base, await draft(), next);
    assert(conflict.conflict && conflict.change);
    assert.equal(conflict.selected.lock, base.lock);
    assert.equal(conflict.content, await draft());
    assert.equal(conflict.change.projection.baseCommit, base.pins.git.commit);
    const clean = await proposeUpdate(base, 'i32.const 3', next);
    assert(!clean.conflict && clean.selected.lock === next.lock && clean.content === 'i32.const 5');
    return { base, next, change: conflict.change };
  });
  // No origin, project, token or live registry survives past the fixture boundary.
  async function build(input: typeof base, name: string, value: number) {
    const receipt = await buildOffline(input.root, input.lock, path(name), wasm);
    assert.equal(tool(path(name), runtime, ['run', '--invoke', 'score()', 'component.wasm']).trim(), String(value));
    return receipt;
  }
  const receipt = await build(base, 'build', 9);
  const updated = await build(next, 'update', 13);
  assert.notDeepEqual(receipt.outputs, updated.outputs);
  const root = path('relocated');
  await cp(base.root, root, { recursive: true });
  assert.deepEqual(await build({ ...base, root }, 'rollback', 9), receipt);
  return { root, lock: base.lock, receipt, updated, change, output: path('rollback') };
}

if (import.meta.main) console.log(JSON.stringify(await prove(Bun.argv[2] ?? '')));
