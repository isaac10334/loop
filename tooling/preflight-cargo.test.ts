import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { affectedCrates, rustSelection } from './preflight-cargo';

const root = process.cwd();
const dir = (name: string) => join(root, 'crates', name);
const member = (name: string, dependencies: { name: string; path?: string }[] = []) =>
  ({ id: name, name, manifest_path: join(dir(name), 'Cargo.toml'), dependencies });
const metadata = (...packages: ReturnType<typeof member>[]) =>
  ({ packages, workspace_members: packages.map(pkg => pkg.id) });

test('Cargo source selection includes transitive consumers of declared path dependencies', () => {
  const dev = { name: 'core', path: dir('core'), kind: 'dev', rename: 'alias', target: 'cfg(windows)' };
  const graph = metadata(member('app', [{ name: 'host', path: dir('host') }]),
    member('host', [dev]), member('core', [{ name: 'serde' }]), member('other'));
  expect(affectedCrates(root, ['crates/app/tests/a.rs'], graph)).toEqual(['app']);
  expect(affectedCrates(root, ['crates/core/src/lib.rs'], graph)).toEqual(['app', 'core', 'host']);
  expect(affectedCrates(root, ['crates/core/src/lib.rs', 'crates/other/src/lib.rs'], graph)).toBeUndefined();
  expect(affectedCrates(root, ['crates/missing/src/lib.rs'], graph)).toBeUndefined();
});

test('ambiguous edges, manifests, shared paths and embedded assets retain workspace coverage', () => {
  const source = 'crates/app/src/main.rs';
  for (const dep of [{ name: 'core' }, { name: 'core', path: dir('external') }]) {
    expect(affectedCrates(root, [source], metadata(member('app', [dep]), member('core')))).toBeUndefined();
  }
  for (const path of ['Cargo.lock', 'Cargo.toml', 'crates/app/Cargo.toml', 'crates/app/build.rs',
    'crates/app/assets/a.wit', 'contracts/a.wit', 'unknown']) {
    expect(rustSelection(root, [source, path])).toBeUndefined();
  }
});
