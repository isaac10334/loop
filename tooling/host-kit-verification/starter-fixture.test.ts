import { expect, test } from 'bun:test';
import { checkPackedSdk, starterTarballs } from './starter-fixture';

const browser = '@loop-kit/host-browser', host = '@loop-kit/host', native = '@loop-kit/host-native';
const pins = { [browser]: '0.2.0', [host]: '0.1.2' };
const packed = { name: browser, version: pins[browser], dependencies: { [host]: '^0.1.2' } };

test('starter checks each archive against its own exact pin and visibility', () => {
  checkPackedSdk(browser, pins, packed);
  for (const change of [{ name: host }, { version: pins[host] }, { private: true }]) {
    expect(() => checkPackedSdk(browser, pins, { ...packed, ...change })).toThrow('identity or visibility');
  }
  const adapter = { name: native, version: '0.1.0' };
  checkPackedSdk(native, { [native]: adapter.version }, { ...adapter, private: true });
  expect(() => checkPackedSdk(native, { [native]: adapter.version }, adapter)).toThrow('identity or visibility');
});

test('local, incompatible and undeclared packed edges cannot hide behind overrides', () => {
  const invalid: Record<string, string>[] = [
    { [host]: 'workspace:^' }, { [host]: 'file:local' }, { [host]: 'link:local' },
    { [host]: '^0.2.0' }, { '@loop-kit/workspace': '^0.1.0' },
  ];
  for (const dependencies of invalid) {
    expect(() => checkPackedSdk(browser, pins, { ...packed, dependencies })).toThrow('Unresolved packed dependency');
  }
});

test('reject non-exact pins and a shared private/public pack directory before installation', async () => {
  const deps = { '@loop-kit/capabilities': '^0.1.2', [host]: pins[host] };
  await expect(starterTarballs('headless', deps, '.')).rejects.toThrow('exact SDK pin');
  await expect(starterTarballs('native', { ...deps, '@loop-kit/ui': '0.1.2', [native]: '0.1.0' }, '.', '.'))
    .rejects.toThrow('private native fixtures');
});
