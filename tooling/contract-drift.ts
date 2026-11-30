/** Canonical WIT ownership and byte-exact packaging/vendor drift guard. */
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

export function inspectContractDrift(root: string): { violations: string[]; derivedCount: number } {
  const registry = JSON.parse(readFileSync(resolve(root, 'contracts/wit-registry.json'), 'utf8')) as {
    schemaVersion: number; derived: { source: string; copy: string; reason: string }[];
  };
  const violations: string[] = [];
  if (registry.schemaVersion !== 1) violations.push('Unsupported WIT registry schema');
  const registered = new Set<string>();
  for (const entry of registry.derived) {
    if (!/^contracts\/.+\.wit$/.test(entry.source) || !entry.copy.endsWith('.wit') ||
        [entry.source, entry.copy].some(path => path.includes('..') || path.includes('\\') || path.startsWith('/')) ||
        !entry.reason || entry.source === entry.copy || registered.has(entry.copy)) {
      violations.push(`Invalid WIT registry entry: ${entry.copy}`);
      continue;
    }
    registered.add(entry.copy);
    try {
      if (!readFileSync(resolve(root, entry.source)).equals(readFileSync(resolve(root, entry.copy))))
        violations.push(`WIT drift: ${entry.copy} differs from ${entry.source}`);
    } catch { violations.push(`Missing WIT source or copy: ${entry.source} -> ${entry.copy}`); }
  }
  for (const entry of registry.derived) if (registered.has(entry.source))
    violations.push(`WIT source is itself derived: ${entry.source}`);
  // Inspect the filesystem, not just Git's tracked set: new untracked WIT must fail too.
  function walk(directory: string) {
    for (const entry of readdirSync(resolve(root, directory), { withFileTypes: true })) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (['.git', 'node_modules', 'target', '.venv'].includes(entry.name) ||
            ['contracts', 'experiments', 'tooling/fixtures'].includes(path)) continue;
        walk(path);
      } else if (entry.name.endsWith('.wit') && !registered.has(path)) {
        violations.push(`Unregistered WIT outside canonical/fixture roots: ${path}`);
      }
    }
  }
  walk('');
  return { violations, derivedCount: registry.derived.length };
}
