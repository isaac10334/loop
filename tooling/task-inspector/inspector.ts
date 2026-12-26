/** One consumer for the terminal and browser. Guests see counts, never task arguments or handles. */
import { createHost, type Scope } from '@loop-kit/host';

export type Counts = readonly [tasks: number, unavailable: number, requested: number];
export type Task = { id: string; provider: string; requested: string[]; unavailable: string | null };
export type Diagnostic = (counts: Counts) => Promise<string>;
export type Contribution = {
  name: string;
  sha256: string;
  open(scope: Scope): Promise<Diagnostic>;
};

type Binding = { generation: number; scope: Scope; provider: Contribution; diagnose: Diagnostic };

export async function inspect(tasks: readonly Task[], installed: readonly Contribution[]) {
  const counts: Counts = [tasks.length, tasks.filter(t => t.unavailable).length,
    tasks.reduce((n, task) => n + task.requested.length, 0)];
  const host = createHost();
  const owner = host.scope({ name: 'task inspector' });
  const sibling = owner.scope({ name: 'catalog' });
  const providers = new Map<string, Contribution>();
  const events: string[] = [];
  function record(event: string) {
    events.push(event);
    if (events.length > 16) events.shift();
  }
  let current: Binding | undefined;
  let prior: Contribution | undefined;
  let staging: Scope | undefined;
  let generation = 0;

  function install(entries: readonly Contribution[]) {
    owner.signal.throwIfAborted();
    const names = new Set<string>();
    for (const entry of entries) {
      if (!/^[a-z][a-z0-9-]{0,47}$/.test(entry.name) || entry.name === 'host' || names.has(entry.name))
        throw Error('E_PANEL_NAME: duplicate or invalid panel name');
      names.add(entry.name);
    }
    for (const entry of entries) providers.set(entry.name, entry);
  }
  function handle() {
    const binding = current!;
    return async () => {
      binding.scope.signal.throwIfAborted();
      const line = await binding.diagnose(counts);
      binding.scope.signal.throwIfAborted();
      return line;
    };
  }
  async function select(name: string, expected: number, rollback = false) {
    owner.signal.throwIfAborted();
    if (staging || generation !== expected) throw Error('E_PANEL_STALE');
    const provider = rollback ? prior : providers.get(name);
    if (!provider) throw Error('E_PANEL_UNKNOWN');
    const scope = staging = owner.scope({ name: provider.name });
    let line: string;
    let diagnose: Diagnostic;
    try {
      const call = await provider.open(scope);
      diagnose = async input => {
        scope.signal.throwIfAborted();
        const value = await call(input);
        scope.signal.throwIfAborted();
        if (!value || /[\x00-\x1f\x7f-\x9f]/.test(value) || new TextEncoder().encode(value).length > 512)
          throw Error('E_PANEL_OUTPUT');
        return value;
      };
      line = await diagnose(counts);
      scope.signal.throwIfAborted();
      if (!rollback && providers.get(name) !== provider) throw Error('E_PANEL_STALE');
    } catch (error) {
      record(`refused ${provider.name}: ${String(error)}`);
      await scope.revoke(error);
      throw error;
    } finally {
      staging = undefined;
    }
    const old = current;
    current = { generation: ++generation, scope, provider, diagnose };
    prior = old?.provider;
    record(`${rollback ? 'rollback' : 'active'} ${generation} ${provider.name} ${provider.sha256}`);
    if (old) {
      await old.scope.revoke(Error('E_PANEL_REPLACED'));
      record(`disposed ${old.generation} ${old.provider.name}`);
    }
    return line;
  }
  providers.set('host', { name: 'host', sha256: 'built-in', open: async () => async ([n, blocked]) => `${blocked} unavailable / ${n} tasks` });
  try {
    install(installed);
    await select('host', 0);
  } catch (error) {
    await host.dispose(error);
    throw error;
  }
  return {
    install, handle,
    select: (name: string, expected = generation) => select(name, expected),
    rollback: (expected = generation) => select('', expected, true),
    cancel: () => staging?.revoke(Error('E_PANEL_CANCELLED')),
    snapshot: () => ({
      owner: owner.id, slot: 'diagnostics', generation, active: current!.provider.name,
      sha256: current!.provider.sha256, previous: prior?.name, installed: [...providers.values()].map(({ name, sha256 }) => ({name, sha256})),
      catalog: { id: sibling.id, closed: sibling.signal.aborted, tasks }, counts, events: events.slice(-16),
    }),
    dispose: () => host.dispose(),
  };
}
export type Inspector = Awaited<ReturnType<typeof inspect>>;
