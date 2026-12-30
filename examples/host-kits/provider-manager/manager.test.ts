import { expect, test } from 'bun:test';
import { createManager, type Action } from './manager';
import { recover } from './recovery';

function fixture() {
  let value: string | null = null;
  const store = { getItem: () => value, setItem: (_: string, next: string) => { value = next; } };
  let allow = true;
  const prompts: string[] = [];
  const manager = createManager(store, summary => { prompts.push(summary); return allow; });
  const run = (action: Action) => manager.run({ action, revision: manager.inspect().revision });
  return { store, manager, run, prompts, deny: () => { allow = false; } };
}

test('preview, explicit decisions and new generations for live changes', () => {
  const { run, manager, prompts, deny } = fixture();
  const details = run('inspect').details.join(' ');
  for (const word of ['Dependencies', 'Account', 'Device', 'Source', 'Permission', 'Cost',
    'Migration', 'Live', 'Restart', 'Rebuild', 'Lock', 'Connected']) expect(details).toContain(word);
  run('acquire');
  run('configureCompact');
  run('bind');
  expect(run('activate').phase).toBe('bound');
  expect(run('authorize').generation).toBe(0);
  expect(prompts[0]).toContain('10 px');
  expect(manager.step()).toBe(0);
  expect(run('activate').generation).toBe(1);
  expect(manager.step()).toBe(10);
  expect(run('revoke').generation).toBe(2);
  expect(manager.step()).toBe(0);
  expect(run('restore').generation).toBe(3);
  expect(manager.step()).toBe(10);
  run('revoke');
  deny();
  expect(run('restore').audit.at(-1)).toContain('Permission denied');
  expect(manager.step()).toBe(0);
  expect(prompts).toHaveLength(3);
});

test('stale, forged and out-of-order requests cannot prompt or issue permission', () => {
  const { manager, prompts, run } = fixture();
  run('acquire');
  run('configure');
  run('bind');
  manager.run({ action: 'authorize', revision: 2 });
  manager.run({ action: 'authorize', revision: 3, approved: true });
  manager.inspect().actions.push('activate');
  expect(run('activate').revision).toBe(3);
  expect(prompts).toHaveLength(0);
  expect(manager.step()).toBe(0);
});

test('a new host verifies its bundle and never loads an old grant', () => {
  const { store, manager, run } = fixture();
  run('acquire');
  run('configure');
  run('bind');
  run('authorize');
  run('activate');
  const fresh = createManager(store, () => false);
  expect(fresh.inspect().phase).toBe('bound');
  expect(fresh.step()).toBe(0);
  const damaged = createManager(store, () => { throw Error(); }, 'wrong bytes');
  expect(damaged.run({ action: 'authorize', revision: 5 }).message).toContain('Broken provider');
  expect(manager.step()).toBe(0);
  store.setItem('', '{');
  expect(createManager(store, () => false).inspect().phase).toBe('broken');
  recover(store);
  expect(createManager(store, () => false).inspect().phase).toBe('missing');
});

test('revocation fails closed when the host cannot record it', () => {
  const { store, run, manager } = fixture();
  run('acquire');
  run('configure');
  run('bind');
  run('authorize');
  run('activate');
  store.setItem = () => { throw Error('quota'); };
  expect(run('revoke').phase).toBe('broken');
  expect(manager.step()).toBe(0);
});
