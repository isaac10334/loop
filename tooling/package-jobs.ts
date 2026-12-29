import { availableParallelism } from 'node:os';

/** Run independent packages together. Drain all running writers on failure. */
export async function packageJobs<T extends { name: string; allows: string[] }>(
  packages: T[], run: (pkg: T) => Promise<void>, limit = Math.min(4, availableParallelism()),
) {
  const pending = new Map(packages.map(pkg => [pkg.name, pkg]));
  while (pending.size) {
    const ready = [...pending.values()].filter(pkg => pkg.allows.every(dep => !pending.has(dep)));
    if (!ready.length) throw Error('Cyclic package prerequisites');
    for (let i = 0; i < ready.length; i += limit) {
      const batch = ready.slice(i, i + limit);
      const results = await Promise.allSettled(batch.map(run));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      for (const pkg of batch) pending.delete(pkg.name);
    }
  }
}
