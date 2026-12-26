/** Shared lifecycle for both views. Only the host binds providers and allocates child scopes. */
import { createHost, type Scope } from '@loop-kit/host';

export type Counts = readonly [tasks: number, unavailable: number, requested: number];
export type Task = { id: string; provider: string; requested: string[]; unavailable: string | null };
export type Diagnostic = (counts: Counts) => Promise<string>;
export type Contribution = {
  name: string;
  sha256: string;
  children?: readonly string[];
  open(scope: Scope): Promise<Diagnostic>;
};
type Selection = { provider: Contribution; leaves: Contribution[] };
type Binding = Selection & { generation: number; scope: Scope; refresh: () => Promise<string> };

async function invoke(scope: Scope, call: Diagnostic, counts: Counts) {
  scope.signal.throwIfAborted();
  const value = await call(counts);
  scope.signal.throwIfAborted();
  if (typeof value !== 'string' || !value || /[\x00-\x1f\x7f-\x9f]/.test(value) || new TextEncoder().encode(value).length > 512)
    throw Error('E_PANEL_OUTPUT');
  return value;
}

export async function inspect(tasks: readonly Task[], installed: readonly Contribution[], activity?: (pending: string) => void) {
  const counts: Counts = [tasks.length, tasks.filter(t => t.unavailable).length,
    tasks.reduce((n, task) => n + task.requested.length, 0)];
  const host = createHost();
  const owner = host.scope({ name: 'task inspector' });
  const sibling = owner.scope({ name: 'catalog' });
  const providers = new Map<string, Contribution>();
  const events: string[] = [];
  function record(event: string) {
    events.push(event);
    if (events.length > 32) events.shift();
  }
  let current: Binding | undefined;
  let prior: Selection | undefined;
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
  function resolve(name: string): Selection {
    const provider = providers.get(name);
    if (!provider) throw Error('E_PANEL_UNKNOWN');
    const names = provider.children;
    if (names && (!Array.isArray(names) || !names.length || names.length > 4 || new Set(names).size !== names.length))
      throw Error('E_PANEL_GRANTS: invalid collection');
    const leaves = (names ?? []).map(id => {
      const leaf = providers.get(id);
      if (!leaf || leaf.children || id === 'host') throw Error(`E_PANEL_GRANTS: ${id} is not an import-free child`);
      return leaf;
    });
    return { provider, leaves };
  }
  async function stage(scope: Scope, {provider, leaves}: Selection) {
    const call = await provider.open(scope);
    if (!leaves.length) return () => invoke(scope, call, counts);
    // A parent adapter only returns after the guest exercised its one-shot borrow.
    const title = await invoke(scope, call, counts);
    const children: Array<() => Promise<string>> = [];
    for (const leaf of leaves) {
      scope.signal.throwIfAborted();
      const child = scope.scope({ name: leaf.name });
      child.defer(() => record(`disposed child ${provider.name}/${leaf.name}`));
      const diagnose = await leaf.open(child);
      children.push(async () => {
        const pending = invoke(child, diagnose, counts);
        activity?.(`${provider.name}/${leaf.name}`);
        try { return await pending; } finally { activity?.(''); }
      });
    }
    return async () => {
      const lines = [title];
      for (const child of children) lines.push(await child());
      scope.signal.throwIfAborted();
      return lines.join(' · ');
    };
  }
  async function select(name: string, expected: number, rollback = false) {
    owner.signal.throwIfAborted();
    if (staging || generation !== expected) throw Error('E_PANEL_STALE');
    const scope = staging = owner.scope({ name: rollback ? 'rollback' : name });
    let selection: Selection;
    let line: string;
    let refresh: () => Promise<string>;
    try {
      const candidate = rollback ? prior : resolve(name);
      if (!candidate) throw Error('E_PANEL_UNKNOWN');
      selection = candidate;
      refresh = await stage(scope, selection);
      line = await refresh();
      scope.signal.throwIfAborted();
      if (!rollback && [selection.provider,...selection.leaves].some(p => providers.get(p.name) !== p)) throw Error('E_PANEL_STALE');
    } catch (error) {
      record(`refused ${rollback ? prior?.provider.name : name}: ${String(error)}`);
      await scope.revoke(error);
      throw error;
    } finally { staging = undefined; }
    const old = current;
    const { provider } = selection;
    current = { ...selection, generation: ++generation, scope, refresh };
    prior = old && {provider: old.provider, leaves: old.leaves};
    for (const leaf of selection.leaves) record(`admitted ${provider.name}/${leaf.name} ${leaf.sha256} imports=none`);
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
    install, handle: () => current!.refresh,
    select: (name: string, expected = generation) => select(name, expected),
    rollback: (expected = generation) => select('', expected, true),
    cancel: () => staging?.revoke(Error('E_PANEL_CANCELLED')),
    snapshot: () => ({
      owner: owner.id, slot: 'diagnostics', generation, active: current!.provider.name,
      sha256: current!.provider.sha256, previous: prior?.provider.name,
      children: current!.leaves.map(({name,sha256}) => ({owner: current!.scope.id, name, sha256})),
      installed: [...providers.values()].map(({name, sha256, children}) => ({name, sha256, children})),
      catalog: { id: sibling.id, closed: sibling.signal.aborted, tasks }, counts, events: [...events],
    }),
    dispose: () => host.dispose(),
  };
}
export type Inspector = Awaited<ReturnType<typeof inspect>>;
