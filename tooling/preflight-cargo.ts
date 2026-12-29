import { dirname, relative } from 'node:path';

interface CargoMetadata {
  workspace_members: string[];
  packages: {
    id: string;
    name: string;
    manifest_path: string;
    dependencies: { name: string; path?: string }[];
  }[];
}

// Select only source edits. Even a member manifest can change unified features
// for unrelated members, so resolver inputs always get the workspace commands.
export function rustSelection(root: string, changed: string[]): string[] | undefined {
  const files = changed.filter(file => file !== 'TASKS.tsv');
  if (!files.length || !files.every(file => /^crates\/[^/]+\/(src|tests|examples)\/.+\.rs$/.test(file))) return;
  try {
    const result = Bun.spawnSync(['cargo', 'metadata', '--locked', '--offline', '--format-version', '1',
      '--all-features', '--no-deps'], { cwd: root });
    if (result.exitCode !== 0) return;
    return affectedCrates(root, files, JSON.parse(result.stdout.toString()));
  } catch {
    // The full Cargo command will report a missing toolchain or invalid workspace.
    return;
  }
}

export function affectedCrates(root: string, files: string[], { packages, workspace_members }: CargoMetadata) {
  const directory = (path: string) => relative(root, path).replaceAll('\\', '/');
  const members = new Map(packages.map(pkg => [directory(dirname(pkg.manifest_path)), pkg.name]));
  if (members.size !== workspace_members.length || new Set(members.values()).size !== members.size ||
      !packages.every(pkg => workspace_members.includes(pkg.id))) return;

  // --no-deps reports declared edges, including optional, renamed, build,
  // target-specific and dev dependencies. Do not prune to the current platform.
  const consumers = new Map(packages.map(pkg => [pkg.name, new Set<string>()]));
  for (const pkg of packages) {
    for (const dep of pkg.dependencies) {
      if (!dep.path && !consumers.has(dep.name)) continue;
      if (!dep.path || members.get(directory(dep.path)) !== dep.name) return;
      consumers.get(dep.name)!.add(pkg.name);
    }
  }
  const selected = new Set<string>();
  for (const file of files) {
    const name = members.get(file.split('/').slice(0, 2).join('/'));
    if (!name) return;
    selected.add(name);
  }
  // Set iteration visits additions, including transitive consumers, once.
  for (const name of selected) for (const consumer of consumers.get(name)!) selected.add(consumer);
  if (selected.size && selected.size < members.size) return [...selected].sort();
}
