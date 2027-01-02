import { expect, test } from 'bun:test';
import { catalog, openStore } from './store.js';

function memory() {
  const values = new Map<string, string>();
  return {
    getItem(key: string) { return values.get(key) ?? null; },
    setItem(key: string, value: string) { values.set(key, value); },
  };
}

test('each host independently replays verified forks, installs and slot-specific undo', async () => {
  const storage = memory();
  const store = await openStore(storage, 'site');
  expect(store.items).toHaveLength(5);
  for (const { slot, variant, digest } of catalog) {
    expect(new Bun.SHA256().update(JSON.stringify({ slot, variant })).digest('hex')).toBe(digest);
  }
  await store.install('lagoon');
  await store.install('solar');
  const fork = await store.fork('orchid', '  Evening  ');
  expect(fork).toMatchObject({ name: 'Evening', source: 'orchid', variant: 'orchid', digest: catalog[1]!.digest });
  expect(fork.id).not.toBe('orchid');
  expect(store.active.theme?.id).toBe('lagoon');
  await store.install(fork.id);
  await store.install('lunar');
  const reloaded = await openStore(storage, 'site');
  expect(reloaded.active.theme).toEqual(fork);
  expect(reloaded.log).toEqual(store.log);
  await reloaded.revert('theme');
  expect(reloaded.active.theme?.id).toBe('lagoon');
  expect(reloaded.active.gear?.id).toBe('lunar');
  expect(reloaded.log.at(-1)).toMatchObject({
    action: 'revert', from: fork.id, to: 'lagoon', slot: 'theme', digest: catalog[0]!.digest,
  });
  await reloaded.revert('theme');
  expect(reloaded.canRevert('theme')).toBe(false);
  await reloaded.revert('gear');
  const restored = await openStore(storage, 'site');
  expect(restored.active.theme).toBeNull();
  expect(restored.active.gear?.id).toBe('solar');
  expect(restored.items.at(-1)).toEqual(fork);
  expect((await openStore(storage, 'desk')).log).toEqual([]);
});

test('unknown items, misleading names and impossible transitions never write', async () => {
  const storage = memory();
  const store = await openStore(storage, 'site');
  await expect(store.install('https://example.com/style.js')).rejects.toThrow('Unknown');
  await expect(store.revert('gear')).rejects.toThrow('no earlier');
  await expect(store.fork('solar', ' oRiGiNaL ')).rejects.toThrow('different name');
  await expect(store.fork('solar', 'LAGOON')).rejects.toThrow('different name');
  await expect(store.fork('solar', 'A\u202eB')).rejects.toThrow('visible');
  await expect(store.fork('solar', ' ')).rejects.toThrow('visible');
  await expect(store.reset()).rejects.toThrow('Only invalid');
  expect(storage.getItem('site')).toBeNull();
  await store.install('solar');
  await expect(store.install('solar')).rejects.toThrow('already');
  expect(store.log).toHaveLength(1);
});

test('reject modified pins, slot changes, foreign fields, broken lineage and false undo before rendering', async () => {
  const storage = memory();
  const store = await openStore(storage, 'site');
  const fork = await store.fork('lagoon', 'My copy');
  await store.install(fork.id);
  await store.revert('theme');
  const [copy, install, undo] = store.log;
  for (const raw of [
    '{', 'null',
    JSON.stringify([{ ...copy, from: 'solar' }]),
    JSON.stringify([copy, { ...install, digest: '0'.repeat(64) }]),
    JSON.stringify([copy, { ...install, slot: 'gear' }]),
    JSON.stringify([copy, { ...install, script: 'https://example.com/' }]),
    JSON.stringify([copy, install, { ...undo, to: 'lagoon', digest: fork.digest }]),
  ]) {
    storage.setItem('site', raw);
    const invalid = await openStore(storage, 'site');
    expect(invalid.error).toContain('invalid');
    expect(invalid.canReset).toBe(true);
    expect(invalid.items).toEqual(catalog);
    expect(invalid.active).toEqual({ theme: null, gear: null });
    await expect(invalid.install('orchid')).rejects.toThrow('invalid');
    expect(storage.getItem('site')).toBe(raw);
    await invalid.reset();
    expect(invalid.error).toBeNull();
    await invalid.install('orchid');
    expect((await openStore(storage, 'site')).active.theme?.id).toBe('orchid');
  }
});

test('another tab changing the journal blocks stale installs and recovery', async () => {
  const storage = memory();
  storage.setItem('site', 'invalid');
  const first = await openStore(storage, 'site');
  const second = await openStore(storage, 'site');
  await first.reset();
  const stale = await openStore(storage, 'site');
  await first.install('lagoon');
  await expect(stale.install('solar')).rejects.toThrow('Reload');
  await expect(second.reset()).rejects.toThrow('Reload');
  expect((await openStore(storage, 'site')).log).toEqual(first.log);
});

test('denied storage keeps previews available, failed writes leave the last saved choice intact', async () => {
  const storage = memory();
  const denied = await openStore({ ...storage, getItem() { throw new Error(); } }, 'site');
  expect(denied.items).toEqual(catalog);
  expect(denied.canReset).toBe(false);
  await expect(denied.install('lunar')).rejects.toThrow('Preview only');
  const store = await openStore(storage, 'site');
  await store.install('lunar');
  const saved = storage.setItem;
  storage.setItem = () => { throw new Error('quota'); };
  await expect(store.revert('gear')).rejects.toThrow('Could not save');
  expect(store.active.gear?.id).toBe('lunar');
  expect(store.log).toHaveLength(1);
  storage.setItem = saved;
  await store.revert('gear');
  expect(store.active.gear).toBeNull();
});

test('a full set of fork choices still allows installation and rollback', async () => {
  const storage = memory();
  const store = await openStore(storage, 'site');
  for (let i = 0; i < 64; i++) await store.fork('orchid', '色'.repeat(46) + i);
  await expect(store.fork('orchid', 'Overflow')).rejects.toThrow('64 appearance forks');
  await store.install(store.items.at(-1)!.id);
  await store.revert('theme');
  const restored = await openStore(storage, 'site');
  expect(restored.items).toHaveLength(69);
  expect(restored.active.theme).toBeNull();
});

test('disposed stores cannot commit changes even without Web Locks', async () => {
  const storage = memory();
  const owner = new AbortController();
  const store = await openStore(storage, 'site', owner.signal);
  await store.install('solar');
  const before = storage.getItem('site');
  owner.abort();
  await expect(store.fork('solar', 'Sun')).rejects.toThrow();
  await expect(store.install('lunar')).rejects.toThrow();
  await expect(store.revert('gear')).rejects.toThrow();
  expect(storage.getItem('site')).toEqual(before);
});

test('a pre-existing Resin fork keeps its identity and pin', async () => {
  const storage = memory();
  const store = await openStore(storage, 'site');
  const fork = await store.fork('orchid', 'Older');
  await store.install(fork.id);
  storage.setItem('site', storage.getItem('site')!.replace('Older', 'Resin'));
  const restored = await openStore(storage, 'site');
  expect(restored.active.theme).toEqual({ ...fork, name: 'Resin' });
  await restored.install('resin');
  await restored.revert('theme');
  expect(restored.active.theme?.id).toBe(fork.id);
  await expect(store.fork('solar', 'RESIN')).rejects.toThrow('different name');
});
