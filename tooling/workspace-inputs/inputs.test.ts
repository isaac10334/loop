/** Portable policy checks always run. The live lane needs the same explicit tools as proof.ts. */
import { strict as assert } from 'node:assert';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'bun:test';
import { buildOffline, prepareInputs } from './index.js';
import { material, scratch, sha, tool } from './material.js';
import { fixture, prove, tools } from './proof.js';

const live = test.skipIf(!Bun.which('git') || !Bun.which('wasm-tools') || !Bun.which('wasmtime'));

test('member traversal and directory links cannot escape the approved root', () => scratch(tmpdir(), async dir => {
  const root = join(dir, 'project');
  await mkdir(root);
  await writeFile(join(dir, 'outside'), 'not an input');
  await symlink(dir, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(material(root, '../outside'), /Invalid source path/);
  await assert.rejects(material(root, 'escape/outside'), /without links/);
}));

live('moving refs, tracked conflict, offline build, update and relocated rollback', () => scratch(tmpdir(), async dir => {
  const { root, lock, output, receipt, updated } = await prove(dir);
  assert.equal(receipt.lock, lock);
  assert.equal(receipt.recipe, updated.recipe);
  assert.notEqual(receipt.source, updated.source);
  assert.deepEqual((await readdir(root)).sort(), ['config.json', 'lock.json', 'manifest.json', 'provider.wasm']);
  assert.equal(sha(await readFile(join(output, 'component.wasm'))), receipt.outputs['component.wasm']);
}), 60_000);

live('a second project reuses the pinned task with an independent workspace member', () => scratch(tmpdir(), async dir => {
  const { wasm, runtime } = tools();
  const [first, second] = await fixture(dir, async ({ project, ports }) => {
    const workspace = join(dir, 'other-project');
    await mkdir(workspace);
    await writeFile(join(workspace, project.member), 'i32.const 10');
    const first = await prepareInputs(project, ports, join(dir, 'one'));
    const second = await prepareInputs(project, { ...ports, workspace }, join(dir, 'two'));
    return [first, second] as const;
  });
  assert.deepEqual(first.pins, second.pins);
  const a = await buildOffline(first.root, first.lock, join(dir, 'out-one'), wasm);
  const b = await buildOffline(second.root, second.lock, join(dir, 'out-two'), wasm);
  assert.equal(a.recipe, b.recipe);
  assert.notEqual(a.source, b.source);
  assert.notDeepEqual(a.outputs, b.outputs);
  assert.equal(tool(join(dir, 'out-two'), runtime, ['run', '--invoke', 'score()', 'component.wasm']).trim(), '17');
}), 60_000);

live('acquisition rejects unapproved routes, unauthorized, missing or corrupt OCI and unexpected world/platform',
  () => scratch(tmpdir(), dir => fixture(dir, async ({ project, ports, move, routes }) => {
    const output = join(dir, 'denied');
    const prepare = () => prepareInputs(project, ports, output);
    await assert.rejects(prepareInputs({ ...project, git: { ...project.git, path: '../escape' } }, ports, output), /Invalid source path/);
    await assert.rejects(prepareInputs({ ...project, git: { ...project.git, repository: 'other/id' } }, ports, output), /Unapproved/);
    await assert.rejects(prepareInputs({ ...project, oci: { ...project.oci, repository: 'other/id' } }, ports, output), /Unapproved/);
    await assert.rejects(prepareInputs(project, { ...ports, registry: { ...ports.registry, token: 'wrong' } }, output), /HTTP 401/);
    const prefix = `/v2/${project.oci.repository}`;
    const manifest = routes.get(`${prefix}/manifests/stable`)!;
    const ref = sha(manifest);
    routes.set(`${prefix}/manifests/${ref}`, Buffer.from('substituted'));
    await assert.rejects(prepareInputs({ ...project, oci: { ...project.oci, ref } }, ports, output), /manifest digest mismatch/);
    const layer = `${prefix}/blobs/${JSON.parse(manifest.toString()).layers[0].digest}`;
    routes.set(layer, Buffer.alloc(routes.get(layer)!.length));
    await assert.rejects(prepare(), /blob mismatch/);
    routes.delete(layer);
    await assert.rejects(prepare(), /HTTP 404/);
    await move(7, 'linux');
    await assert.rejects(prepare(), /Wrong platform/);
    await move(8, 'wasip2', 'different');
    await assert.rejects(prepare(), /Component WIT mismatch/);
    assert(!(await readdir(dir)).includes('denied'));
  })), 60_000);

live('offline replay fails closed for a substituted tool, lock, config, manifest, component or missing bytes',
  () => scratch(tmpdir(), async dir => {
    const { wasm, git } = tools();
    const { root, lock } = await fixture(dir, ({ project, ports }) => prepareInputs(project, ports, join(dir, 'prepared')));
    const output = join(dir, 'denied');
    const replay = () => buildOffline(root, lock, output, wasm);
    await assert.rejects(buildOffline(root, lock, output, git), /toolchain mismatch/);
    for (const [name, error] of [['config.json', /blob mismatch/], ['manifest.json', /manifest digest mismatch/],
      ['provider.wasm', /blob mismatch/], ['lock.json', /Lock digest mismatch/]] as const) {
      const file = join(root, name);
      const original = await readFile(file);
      await writeFile(file, Buffer.alloc(original.length));
      await assert.rejects(replay(), error);
      await writeFile(file, original);
    }
    const incomplete = join(dir, 'incomplete');
    await mkdir(incomplete);
    await writeFile(join(incomplete, 'lock.json'), await readFile(join(root, 'lock.json')));
    await assert.rejects(buildOffline(incomplete, lock, output, wasm), /ENOENT/);
    assert(!(await readdir(dir)).includes('denied'));
  }), 60_000);
