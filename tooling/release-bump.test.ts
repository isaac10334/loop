import { expect, test } from 'bun:test';
import { bumpCargoToml } from './release-bump';
import { checkPackedRange, checkWorkspaceVersions } from './release';
import { packages } from './packages';

test('workspace versions are checked even when frozen install would succeed', () => {
  const entries = Object.fromEntries(packages.map(pkg => [`packages/${pkg.directory}`, {name:pkg.name,version:pkg.version}]));
  const check = () => checkWorkspaceVersions(JSON.stringify({workspaces: entries}));
  expect(check).not.toThrow();
  entries['packages/host']!.version = '0.0.0-stale';
  expect(check).toThrow(/Stale bun.lock entry: @loop-kit\/host@/);
  delete entries['packages/host'];
  expect(check).toThrow(/Stale bun.lock/);
});

test('packed dependency floors must match the selected SDK, not just satisfy semver', () => {
  for (const range of ['^0.1.0', 'file:../host', 'link:a', 'workspace:^', '*']) {
    expect(checkPackedRange('workspace:^', range, '0.1.2')).toBe(false);
  }
  expect(checkPackedRange('workspace:^', '^0.1.2', '0.1.2')).toBe(true);
  expect(checkPackedRange('workspace:0.2.0-canary.1', '0.2.0-canary.1', '0.2.0-canary.1')).toBe(true);
});

test('coordinating the CLI and host preserves independent crate pins', () => {
  const root = '[workspace.package]\nversion = "0.2.0"\n';
  expect(bumpCargoToml(root, '0.3.0', true)).toBe(root.replace('0.2.0', '0.3.0'));
  const deps = ['loop-core', 'loop-captp', 'loop-cloud', 'loop-host']
    .map(name => `${name} = { path = "../${name}", version = "=${name === 'loop-host' ? '0.2.0' : '0.1.1'}" }`)
    .join('\n');
  expect(bumpCargoToml(deps, '0.3.0', false)).toBe(deps.replace('=0.2.0', '=0.3.0'));
});
