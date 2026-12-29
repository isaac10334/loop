// Inspection of pinned wasm-tools output only. Matching names across versions
// locates changes for review. It never authorizes linking or selects a provider.
type Row = Record<string, unknown>;
type Mode = 'borrow' | 'own';
type Resolved = { signature: string; mode?: Mode; resource?: boolean };

function check(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Error(`Out-of-profile or malformed resolved WIT: ${detail}`);
}

function row(value: unknown, fields?: string[]): Row {
  check(value && typeof value === 'object' && !Array.isArray(value), 'expected object');
  if (fields) {
    for (const key of Object.keys(value)) check(fields.includes(key), `unexpected field ${key}`);
  }
  return value as Row;
}

function list(value: unknown): unknown[] {
  check(Array.isArray(value), 'expected array');
  return value;
}

function at(table: unknown[], id: unknown): Row {
  check(typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 && id < table.length, 'unresolved index');
  return row(table[id]);
}

function name(value: unknown): string {
  check(typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9-]*$/.test(value), 'expected name');
  return value;
}

function entries(value: unknown) {
  return Object.entries(row(value)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

function inspect(document: unknown) {
  const doc = row(document, ['packages', 'interfaces', 'worlds', 'types']);
  const packages = list(doc.packages), interfaces = list(doc.interfaces), worlds = list(doc.worlds), types = list(doc.types);
  // This profile has one version per package. Never pair ambiguous releases.
  const versions = new Map<string, string>();
  for (const item of packages) {
    const id = row(item, ['name', 'interfaces', 'worlds', 'docs']).name;
    check(typeof id === 'string' && /^[\w-]+:[\w-]+@\d+\.\d+\.\d+(-[\w.-]+)?(\+[\w.-]+)?$/.test(id), 'versioned package');
    const [pkg, version] = id.split('@');
    check(!versions.has(pkg), 'ambiguous package');
    versions.set(pkg, version);
  }
  check(versions.size, 'missing package');

  function identity(table: 'interfaces' | 'worlds', id: unknown) {
    const item = at(table === 'interfaces' ? interfaces : worlds, id);
    const pkg = at(packages, item.package);
    const key = name(item.name);
    check(row(pkg[table])[key] === id, 'unresolved package member');
    const [owner, version] = String(pkg.name).split('@');
    return `${owner}/${key}@${version}`;
  }
  for (const [i, pkg] of packages.entries()) {
    for (const table of ['interfaces', 'worlds'] as const) {
      for (const [key, id] of entries(row(pkg)[table])) {
        const member = at(table === 'interfaces' ? interfaces : worlds, id);
        check(member.package === i && member.name === key, 'invalid package member');
      }
    }
  }

  // Expand aliases, retaining every nominal owner, including dependencies.
  function resolve(ref: unknown, depth = 0): Resolved {
    check(depth < 64, 'cyclic or deep alias');
    if (typeof ref === 'string') {
      check(/^(bool|[us](8|16|32|64)|f(32|64)|char|string)$/.test(ref), 'primitive');
      return { signature: ref };
    }
    const type = at(types, ref);
    let prefix = '';
    if (type.name !== null || type.owner !== null) {
      const owner = row(type.owner, ['interface']).interface;
      const key = name(type.name);
      check(row(at(interfaces, owner).types)[key] === ref, 'invalid type owner');
      prefix = `${identity('interfaces', owner)}.${key}=`;
    }
    if (type.kind === 'resource') {
      check(prefix, 'anonymous resource');
      return { signature: prefix + 'resource', resource: true };
    }
    const kind = entries(type.kind);
    check(kind.length === 1, 'type kind');
    const [[tag, value]] = kind;
    if (tag === 'type') {
      const target = resolve(value, depth + 1);
      return { ...target, signature: prefix + target.signature };
    }
    check(tag === 'handle', `type kind ${tag}`);
    const handle = entries(value);
    check(handle.length === 1, 'handle');
    const [[mode, id]] = handle;
    const target = resolve(id, depth + 1);
    check((mode === 'borrow' || mode === 'own') && target.resource, 'resource handle');
    return { signature: `${prefix}${mode}<${target.signature}>`, mode };
  }
  types.forEach((type, id) => {
    row(type, ['name', 'owner', 'kind', 'docs']);
    resolve(id);
  });

  const ownership = new Map<string, Mode>();
  function signature(path: string, key: string, value: unknown) {
    const fn = row(value, ['name', 'kind', 'params', 'result', 'docs']);
    check(fn.kind === 'freestanding' && fn.name === name(key), 'expected synchronous freestanding function');
    function slot(label: string, ref: unknown) {
      const type = resolve(ref);
      check(!type.resource, 'expected resource handle');
      if (type.mode) ownership.set(`${path}.${key}.${label}`, type.mode);
      return [label, type.signature];
    }
    const params = list(fn.params).map(p => row(p, ['name', 'type', 'docs']));
    check(new Set(params.map(p => p.name)).size === params.length, 'duplicate parameter');
    return [key, params.map(p => slot('param.' + name(p.name), p.type)),
      fn.result === undefined ? null : slot('result', fn.result)];
  }

  const surfaces = interfaces.map((item, id) => {
    const iface = row(item, ['name', 'types', 'functions', 'package', 'docs']);
    const full = identity('interfaces', id);
    const declarations = entries(iface.types).map(([key, ref]) => {
      const type = at(types, ref);
      check(type.name === key && row(type.owner).interface === id, 'incorrect type reference');
      return [key, resolve(ref).signature];
    });
    const functions = entries(iface.functions).map(([key, fn]) => signature(full.split('@')[0], key, fn));
    return JSON.stringify([full, declarations, functions]);
  });
  const importers = new Map<string, { full: string; imports: string[] }>();
  const contracts = worlds.map((item, id) => {
    const world = row(item, ['name', 'imports', 'exports', 'package', 'docs']);
    const full = identity('worlds', id), path = full.split('@')[0];
    function side(direction: 'imports' | 'exports') {
      return entries(world[direction]).map(([key, value]) => {
        const entry = row(value);
        check(Object.keys(entry).length === 1, 'world item');
        if ('function' in entry) return JSON.stringify(signature(`${path}.${direction}`, key, entry.function));
        const ref = row(entry.interface, ['id']).id;
        check(typeof ref === 'number' && key === `interface-${ref}` && surfaces[ref], 'interface import/export');
        return surfaces[ref];
      }).sort();
    }
    const imports = side('imports');
    importers.set(path, { full, imports });
    return JSON.stringify([full, imports, side('exports')]);
  });
  const snapshot = JSON.stringify([Array.from(versions).sort(), surfaces.sort(), contracts.sort()]);
  return { snapshot, ownership, importers };
}

export function compareContracts(before: unknown, after: unknown) {
  const old = inspect(before), next = inspect(after);
  const affectedImporters: string[] = [];
  for (const [path, { full, imports }] of old.importers) {
    const replacement = next.importers.get(path);
    if (imports.length && JSON.stringify(imports) !== JSON.stringify(replacement?.imports)) affectedImporters.push(full);
  }
  const ownershipChanges: { path: string; from: Mode; to: Mode }[] = [];
  for (const path of Array.from(old.ownership.keys()).sort()) {
    const from = old.ownership.get(path)!, to = next.ownership.get(path);
    if (to && from !== to) ownershipChanges.push({ path, from, to });
  }
  return { changed: old.snapshot !== next.snapshot, affectedImporters: affectedImporters.sort(), ownershipChanges };
}
