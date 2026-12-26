/** Compiler-resolved package graph and architecture policy. Type-only edges remain edges. */
import ts from "typescript";
import {
  realpathSync,
  readdirSync,
  existsSync,
  readFileSync,
  statSync,
} from "node:fs";
import { resolve, relative, dirname, sep } from "node:path";
import { builtinModules } from "node:module";
import { createHash } from "node:crypto";
export interface PackageRule {
  path: string;
  owner: string;
  role: string;
  allows: string[];
  sourceRoots?: string[];
  layerOverrides?: Record<string, string>;
}
export interface Policy {
  version: number;
  exceptionLimit: number;
  exceptions: {
    file: string;
    target: string;
    rule: string;
    owner: string;
    reason: string;
  }[];
  packages: Record<string, PackageRule>;
  layers: Record<string, string[]>;
}
export interface Violation {
  file: string;
  target: string;
  rule: string;
  message: string;
  publicEntrypoint?: string;
}
export interface Edge {
  file: string;
  specifier: string;
  target: string;
  from: string;
  to: string;
}
const slash = (value: string) => value.split(sep).join("/");
const react = /^(?:npm:)?react(?:-dom)?(?:@|\/|$)/;
/** Inspect actual resolutions, not lock keys (which can be aliases or parent-qualified). */
export function forbiddenResolutions(lock: string): string[] {
  const { packages } = Bun.JSONC.parse(lock) as { packages: Record<string, [string, ...unknown[]]> };
  return Object.values(packages).map(([id]) => id).filter(id => react.test(id));
}
const excluded = new Set(["node_modules", "dist", "generated", "target", "test", "tests", "fixtures", ".git"]);
const nonImplementation = new Set([
  "build", "out", "coverage", "docs", "specs", "knowledge", "downstream", "vendor", "__fixtures__",
]);
export function filesUnder(path: string, repository = false): string[] {
  if (!existsSync(path)) return [];
  const include = repository ? /(?:\.[cm]?[jt]sx?$|^package\.json$)/ : /\.[cm]?tsx?$/;
  if (statSync(path).isFile()) return include.test(path) ? [path] : [];
  return readdirSync(path, { withFileTypes: true }).flatMap((item) => {
    const file = resolve(path, item.name);
    if (!item.isDirectory()) return item.isFile() && include.test(item.name) ? [file] : [];
    if (excluded.has(item.name) || (repository && (item.name.startsWith(".") || nonImplementation.has(item.name)))) return [];
    return filesUnder(file, repository);
  });
}
export function inspect(root: string, policy: Policy) {
  root = realpathSync(root);
  const packages = Object.entries(policy.packages).map(([name, rule]) => ({
    name,
    ...rule,
    absolute: realpathSync(resolve(root, rule.path)),
    manifest: JSON.parse(
      readFileSync(resolve(root, rule.path, "package.json"), "utf8"),
    ),
  }));
  const names = new Map<string, string>();
  function packageName(path: string): string {
    const directory = dirname(path);
    if (!names.has(directory)) {
      const manifest = resolve(directory, "package.json");
      const name = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).name : undefined;
      names.set(directory, name ?? (dirname(directory) === directory ? "" : packageName(directory)));
    }
    return names.get(directory)!;
  }
  const owner = (path: string) => {
    const configured = packages.find(
      (pkg) => path === pkg.absolute || path.startsWith(pkg.absolute + sep),
    );
    if (configured) return configured;
    // Optional installed links can resolve outside this checkout. Attribute the
    // real target by its owning manifest, including relative/alias imports.
    const name = packageName(path);
    return packages.find((pkg) => pkg.name === name);
  };
  const violations: Violation[] = [],
    edges: Edge[] = [];
  const rootManifest = resolve(root, "package.json");
  if (existsSync(rootManifest)) {
    const workspace = JSON.parse(readFileSync(rootManifest, "utf8")).workspaces;
    const patterns = Array.isArray(workspace)
      ? workspace
      : (workspace?.packages ?? []);
    for (const pattern of patterns) {
      const star = pattern.indexOf("*");
      const directory = resolve(
        root,
        star < 0 ? pattern : pattern.slice(0, star),
      );
      const candidates =
        star < 0
          ? [directory]
          : existsSync(directory)
            ? readdirSync(directory, { withFileTypes: true })
                .filter((item) => item.isDirectory())
                .map((item) => resolve(directory, item.name))
            : [];
      for (const candidate of candidates) {
        const manifest = resolve(candidate, "package.json");
        if (existsSync(manifest)) {
          const name = JSON.parse(readFileSync(manifest, "utf8")).name;
          if (!policy.packages[name])
            violations.push({
              file: slash(relative(root, manifest)),
              target: name,
              rule: "unowned-package",
              message:
                "Every workspace package requires an explicit architecture policy owner",
            });
        }
      }
    }
  }
  const add = (
    file: string,
    target: string,
    rule: string,
    message: string,
    publicEntrypoint?: string,
  ) =>
    violations.push({
      file: slash(relative(root, file)),
      target,
      rule,
      message,
      ...(publicEntrypoint ? { publicEntrypoint } : {}),
    });
  const layer = (path: string, pkg: (typeof packages)[number]) => {
    const local = slash(relative(pkg.absolute, path));
    const override = Object.entries(pkg.layerOverrides ?? {})
      .sort(([a], [b]) => b.length - a.length)
      .find(([prefix]) => local === prefix || local.startsWith(prefix + "/"));
    return (
      override?.[1] ??
      local.split("/").find((part) => part in policy.layers) ??
      pkg.role
    );
  };
  if (
    policy.exceptions.length > policy.exceptionLimit ||
    policy.exceptions.some((item) => !item.owner || !item.reason)
  )
    add(
      root,
      "policy",
      "exception-budget",
      "Exceptions require owner/reason and cannot exceed the reviewed budget",
    );
  for (const pkg of packages) {
    if (pkg.manifest.name !== pkg.name)
      add(
        pkg.absolute,
        pkg.name,
        "manifest",
        "Policy and manifest names differ",
      );
    for (const [name, version] of Object.entries({
      ...pkg.manifest.dependencies,
      ...pkg.manifest.devDependencies,
      ...pkg.manifest.optionalDependencies,
    }))
      if (
        typeof version === "string" &&
        /^(link:|file:[A-Za-z]:|file:\/)/.test(version)
      )
        add(
          resolve(pkg.absolute, "package.json"),
          name,
          "local-manifest",
          "Publishable manifests cannot depend on developer machine paths",
        );
  }
  const forbidReact = (file: string, target: string) =>
    add(file, target, "no-react", "Keep React and React DOM in downstream hosts, not first-party code or dependencies");
  const lock = resolve(root, "bun.lock");
  if (existsSync(lock))
    for (const id of forbiddenResolutions(readFileSync(lock, "utf8"))) forbidReact(lock, id);
  const remaining = new Set<string>();
  for (const file of filesUnder(root, true)) {
    const path = slash(relative(root, file));
    if (path === "crates/loop-cli/assets/skills.mjs" || /\.(test|spec|generated)\.[cm]?[jt]sx?$/.test(path)) continue;
    if (!path.endsWith(".json")) {
      remaining.add(file);
      continue;
    }
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "bundledDependencies", "bundleDependencies"]) {
      const deps = manifest[field];
      for (const [key, value] of Object.entries(deps ?? {})) {
        const name = Array.isArray(deps) ? String(value) : key;
        if (react.test(name) || (typeof value === "string" && value.startsWith("npm:") && react.test(value)))
          forbidReact(file, `${field}.${name}`);
      }
    }
  }
  const configs = new Map<string, ts.CompilerOptions>();
  function optionsFor(directory: string) {
    const path = ts.findConfigFile(directory, ts.sys.fileExists);
    if (!path) return {} as ts.CompilerOptions;
    if (!configs.has(path)) {
      const config = ts.readConfigFile(path, ts.sys.readFile).config ?? {};
      // Files are already enumerated; don't glob build output again for each config.
      configs.set(path, ts.parseJsonConfigFileContent(config, { ...ts.sys, readDirectory: () => [] }, dirname(path)).options);
    }
    return configs.get(path)!;
  }
  // Reuse the same compiler visitor for non-graph code (examples, starters,
  // tooling, JS). Never turn those consumers into workspace graph edges.
  for (const pkg of [...packages, undefined]) {
    const sourceFiles = pkg ? [...new Set((pkg.sourceRoots ?? ["src"]).flatMap(
      (sourceRoot) => filesUnder(resolve(pkg.absolute, sourceRoot)),
    ))] : [...remaining];
    if (!sourceFiles.length) continue;
    const program = ts.createProgram(sourceFiles, {
      ...(pkg ? optionsFor(pkg.absolute) : { allowJs: true }),
      noResolve: true,
      noLib: true,
    });
    const checker = program.getTypeChecker();
    for (const file of sourceFiles) {
      const firstParty = remaining.delete(file);
      const tool = slash(relative(root, file)).startsWith("tooling/");
      const options = optionsFor(dirname(file));
      const source = program.getSourceFile(file)!;
      const portable = pkg && ["contracts", "domain", "application"].includes(layer(file, pkg));
      const check = (
        specifier: string,
        resolutionMode: ts.ResolutionMode = source.impliedNodeFormat ??
          (pkg?.manifest.type === "module" ? ts.ModuleKind.ESNext : ts.ModuleKind.CommonJS),
        implicit = false,
      ) => {
        const resolved = ts.resolveModuleName(specifier, file, options, ts.sys, undefined, undefined, resolutionMode).resolvedModule;
        let result = resolved && realpathSync(resolved.resolvedFileName);
        const resolvedName = result ? packageName(result) : "";
        const alias = Object.entries(options.paths ?? {}).find(([pattern]) => {
          const [prefix, suffix] = pattern.split("*");
          return pattern.includes("*")
            ? specifier.startsWith(prefix!) && specifier.endsWith(suffix ?? "")
            : specifier === pattern;
        });
        // A clean checkout need not have the forbidden dependency installed.
        const targets = result ? [result] : alias?.[1] ?? [];
        const viaPath = targets.some(path => react.test(slash(path).replace(/^(?:.*\/)?node_modules\//, "")));
        if (firstParty && (react.test(specifier) || react.test(resolvedName) || react.test(resolved?.packageId?.name ?? "") || viaPath))
          forbidReact(file, specifier);
        if (!pkg || implicit) return;
        const bare =
          !specifier.startsWith(".") &&
          !specifier.startsWith("/") &&
          !/^[A-Za-z]:/.test(specifier);
        const imported = specifier.startsWith("@")
          ? specifier.split("/").slice(0, 2).join("/")
          : specifier.split("/")[0]!;
        const declared = {
          ...pkg.manifest.dependencies,
          ...pkg.manifest.peerDependencies,
          ...pkg.manifest.optionalDependencies,
        };
        const targetPackage = packages.find(
          (candidate) => candidate.name === imported,
        );
        if (!result && targetPackage) {
          const exported =
            targetPackage.manifest.exports?.[
              specifier === imported
                ? "."
                : "./" + specifier.slice(imported.length + 1)
            ];
          const destination =
            typeof exported === "string"
              ? exported
              : (exported?.types ?? exported?.import);
          if (destination)
            result = resolve(targetPackage.absolute, destination);
        }
        const platform =
          builtinModules.includes(specifier.replace(/^node:/, "")) ||
          specifier.startsWith("bun:");
        if (
          bare &&
          !alias &&
          !platform &&
          imported !== pkg.name &&
          !declared[imported]
        )
          add(
            file,
            specifier,
            "undeclared",
            "Declare this dependency in the importing package manifest",
            targetPackage?.name,
          );
        if (
          bare &&
          targetPackage &&
          specifier !== imported &&
          !targetPackage.manifest.exports?.[
            "./" + specifier.slice(imported.length + 1)
          ]
        )
          add(
            file,
            specifier,
            "private-import",
            "Import through a declared package export",
            targetPackage.name,
          );
        if (bare && portable && (platform || react.test(specifier) || specifier.startsWith("node:")))
          add(
            file,
            specifier,
            "portable-layer",
            "Inward layers cannot import platform implementations",
          );
        if (platform) return;
        if (!result) {
          try {
            const asset = Bun.resolveSync(specifier, dirname(file));
            if (!/\.[cm]?[jt]sx?$/.test(asset) && existsSync(asset)) return;
          } catch {
            /* Compiler resolution below reports the source import. */
          }
        }
        if (!result && specifier.startsWith(".")) {
          const asset = resolve(dirname(file), specifier);
          if (existsSync(asset) && !/[cm]?tsx?$/.test(asset)) return;
        }
        if (!result) {
          add(
            file,
            specifier,
            "unresolved",
            "Import did not resolve using the package tsconfig and exports",
          );
          return;
        }
        const target = existsSync(result)
            ? realpathSync(result)
            : resolve(result),
          destination = owner(target);
        if (portable) {
          const outer = (name: string) => name.startsWith("@polyengine/") || ["react", "react-dom", "electrobun", "wry", "tao", "wasmtime"].includes(name);
          if (outer(imported) || outer(resolvedName)) add(file, specifier, "portable-layer", "Inward layers cannot import Component engines or platform implementations");
        }
        if (!destination) return;
        edges.push({
          file: slash(relative(root, file)),
          specifier,
          target: slash(relative(root, target)),
          from: pkg.name,
          to: destination.name,
        });
        if (destination.name !== pkg.name) {
          if (!pkg.allows.includes(destination.name))
            add(
              file,
              slash(relative(root, target)),
              "package-edge",
              `${pkg.name} may not depend on ${destination.name}`,
              destination.name,
            );
          if (!bare || alias)
            add(
              file,
              slash(relative(root, target)),
              "private-import",
              "Cross-package relative/path-alias imports bypass public exports",
              destination.name,
            );
          if (!declared[destination.name])
            add(
              file,
              destination.name,
              "undeclared",
              "Declare the resolved workspace package dependency",
              destination.name,
            );
        } else {
          const fromLayer = layer(file, pkg),
            toLayer = layer(target, pkg);
          if (
            fromLayer !== toLayer &&
            !policy.layers[fromLayer]?.includes(toLayer)
          )
            add(
              file,
              slash(relative(root, target)),
              "layer-edge",
              `${fromLayer} cannot import ${toLayer}`,
            );
        }
      };
      let checkedJsx = false;
      const browserGlobals = ["window", "document", "navigator", "localStorage"];
      const visit = (node: ts.Node) => {
        if (!checkedJsx && (ts.isJsxOpeningLikeElement(node) || ts.isJsxFragment(node))) {
          checkedJsx = true;
          const header = source.getLeadingTriviaWidth() ? source.text.slice(0, source.getLeadingTriviaWidth()) : "";
          const base = header.match(/@jsxImportSource\s+(\S+)/)?.[1] ?? options.jsxImportSource;
          const runtime = header.match(/@jsxRuntime\s+(\w+)/)?.[1];
          if (runtime !== "classic" && (base || runtime === "automatic" ||
              options.jsx === ts.JsxEmit.ReactJSX || options.jsx === ts.JsxEmit.ReactJSXDev))
            check(`${base ?? "react"}/${options.jsx === ts.JsxEmit.ReactJSXDev ? "jsx-dev-runtime" : "jsx-runtime"}`, undefined, true);
        }
        if (ts.isExternalModuleReference(node) && ts.isStringLiteralLike(node.expression))
          check(node.expression.text, ts.ModuleKind.CommonJS);
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          const callee = node.expression;
          let name: string | undefined;
          if (ts.isIdentifier(callee)) {
            const binding = checker.getSymbolAtLocation(callee)?.declarations?.find(ts.isImportSpecifier);
            name = binding?.propertyName?.text ?? callee.text;
          } else if (ts.isPropertyAccessExpression(callee)) {
            name = callee.name.text;
          } else if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
            name = callee.argumentExpression.text;
          }
          if (ts.isCallExpression(node) && name && ["useEffect", "useLayoutEffect", "useInsertionEffect"].includes(name))
            add(file, name, "effect-hook", "Derive values directly or bind external work to an explicit host scope with disposal");
          if (tool && ts.isCallExpression(node) && ts.isVoidExpression(node.parent) &&
              !ts.isIdentifier(callee) && name && ["dispose", "cancel", "release", "revoke"].includes(name))
            add(file, name, "discarded-cleanup", "Await tool cleanup or handle rejection before detaching it; call synchronous cleanup directly");
          const callback = node.arguments?.[0];
          if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
              callback.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) {
            if (ts.isNewExpression(node) && name === "Promise")
              add(file, name, "async-executor", "Return an async function's promise; a Promise executor ignores its return value");
            if (ts.isCallExpression(node) && !ts.isIdentifier(callee) && name === "forEach")
              add(file, name, "async-for-each", "Await each item in a for...of loop or await Promise.all over independent work");
          }
        }
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        )
          check(node.moduleSpecifier.text, ts.getModeForUsageLocation(source, node.moduleSpecifier, options));
        if (
          ts.isImportTypeNode(node) &&
          ts.isLiteralTypeNode(node.argument) &&
          ts.isStringLiteral(node.argument.literal)
        )
          check(node.argument.literal.text, ts.getModeForUsageLocation(source, node.argument.literal, options));
        if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) &&
              node.expression.text === "require"))
        ) {
          const arg = node.arguments[0];
          const mode = node.expression.kind === ts.SyntaxKind.ImportKeyword ? ts.ModuleKind.ESNext : ts.ModuleKind.CommonJS;
          if (arg && ts.isStringLiteralLike(arg)) check(arg.text, mode);
          else if (arg && !pkg) {
            // Non-package tools may load host-selected modules. Check the alternatives
            // the compiler can prove without evaluating any user code.
            const type = checker.getTypeAtLocation(arg);
            for (const candidate of type.isUnion() ? type.types : [type])
              if (candidate.isStringLiteral()) check(candidate.value, mode);
          } else if (pkg)
            add(
              file,
              "dynamic import",
              "unresolved-dynamic",
              "Computed imports require an explicit reviewed exception",
            );
        }
        if (
          portable && ts.isIdentifier(node) && browserGlobals.includes(node.text) &&
          !checker
            .getSymbolAtLocation(node)
            ?.declarations?.some(
              (declaration) => declaration.getSourceFile() === source,
            ) &&
          !(
            (ts.isPropertySignature(node.parent) ||
              ts.isPropertyDeclaration(node.parent) ||
              ts.isPropertyAssignment(node.parent) ||
              ts.isMethodDeclaration(node.parent) ||
              ts.isMethodSignature(node.parent)) &&
            node.parent.name === node
          ) &&
          !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
        )
          add(
            file,
            node.text,
            "browser-global",
            "Inject a portable dependency port instead of browser globals",
          );
        if (
          ts.isPropertyAccessExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === "globalThis" &&
          portable && browserGlobals.includes(node.name.text)
        )
          add(
            file,
            "globalThis." + node.name.text,
            "browser-global",
            "Inject a portable dependency port instead of browser globals",
          );
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  const manifestEdges = packages.flatMap((pkg) =>
    Object.keys({
      ...pkg.manifest.dependencies,
      ...pkg.manifest.peerDependencies,
      ...pkg.manifest.optionalDependencies,
      ...pkg.manifest.devDependencies,
    })
      .filter((name) => packages.some((target) => target.name === name))
      .map((name) => ({
        from: pkg.name,
        to: name,
        file: slash(relative(root, resolve(pkg.absolute, "package.json"))),
        specifier: name,
        target: policy.packages[name]!.path,
      })),
  );
  for (const edge of manifestEdges)
    if (!policy.packages[edge.from]!.allows.includes(edge.to))
      add(
        resolve(root, edge.file),
        edge.to,
        "package-edge",
        `${edge.from} manifest may not depend on ${edge.to}`,
        edge.to,
      );
  const cycleKeys = new Set<string>();
  for (const pkg of packages) {
    const walk = (name: string, path: string[]) => {
      for (const edge of [...edges, ...manifestEdges].filter(
        (edge) => edge.from === name && edge.to !== name,
      )) {
        if (edge.to === pkg.name) {
          const cycle = [...path, name, pkg.name];
          const key = [...new Set(cycle)].sort().join("|");
          if (!cycleKeys.has(key)) {
            cycleKeys.add(key);
            add(
              resolve(root, edge.file),
              edge.to,
              "package-cycle",
              cycle.join(" -> "),
            );
          }
        } else if (!path.includes(edge.to) && edge.to !== name)
          walk(edge.to, [...path, name]);
      }
    };
    walk(pkg.name, []);
  }
  // Tarjan components retain type-only edges. Fingerprint the complete edge set:
  // an exception cannot silently authorize a new cycle inside an existing group.
  const adjacency = new Map<string, Set<string>>();
  for (const edge of edges.filter((edge) => edge.from === edge.to)) {
    if (!adjacency.has(edge.file)) adjacency.set(edge.file, new Set());
    adjacency.get(edge.file)!.add(edge.target);
  }
  const indices = new Map<string, number>(),
    low = new Map<string, number>();
  const stack: string[] = [],
    pending = new Set<string>();
  let index = 0;
  function component(file: string) {
    indices.set(file, index);
    low.set(file, index++);
    stack.push(file);
    pending.add(file);
    for (const target of adjacency.get(file) ?? []) {
      if (!indices.has(target)) {
        component(target);
        low.set(file, Math.min(low.get(file)!, low.get(target)!));
      } else if (pending.has(target))
        low.set(file, Math.min(low.get(file)!, indices.get(target)!));
    }
    if (low.get(file) !== indices.get(file)) return;
    const members: string[] = [];
    let current: string;
    do {
      current = stack.pop()!;
      pending.delete(current);
      members.push(current);
    } while (current !== file);
    if (members.length === 1 && !adjacency.get(file)?.has(file)) return;
    members.sort();
    const included = new Set(members);
    const connections = members
      .flatMap((from) =>
        [...(adjacency.get(from) ?? [])]
          .filter((to) => included.has(to))
          .map((to) => `${from} -> ${to}`),
      )
      .sort();
    const fingerprint = createHash("sha256")
      .update(connections.join("\n"))
      .digest("hex")
      .slice(0, 16);
    add(
      resolve(root, members[0]!),
      members[0] + "#cycle=" + fingerprint,
      "module-cycle",
      `Mutually dependent modules (including types): ${members.join(", ")}. Break an edge through an inward public contract.`,
    );
  }
  for (const file of adjacency.keys()) if (!indices.has(file)) component(file);
  for (const exception of policy.exceptions)
    if (
      !violations.some(
        (violation) =>
          exception.file === violation.file &&
          exception.target === violation.target &&
          exception.rule === violation.rule,
      )
    )
      violations.push({
        file: exception.file,
        target: exception.target,
        rule: "stale-exception",
        message:
          "Remove this exception: it no longer matches an active violation",
      });
  const unique = [
    ...new Map(
      violations.map((violation) => [
        violation.file + "|" + violation.target + "|" + violation.rule,
        violation,
      ]),
    ).values(),
  ];
  const active = unique.filter(
    (violation) =>
      !policy.exceptions.some(
        (exception) =>
          exception.file === violation.file &&
          exception.target === violation.target &&
          exception.rule === violation.rule,
      ),
  );
  return {
    packages: packages.map(({ absolute, manifest, ...pkg }) => ({
      ...pkg,
      realpath: absolute,
      exports: manifest.exports,
      dependencies: manifest.dependencies ?? {},
      scripts: manifest.scripts ?? {},
    })),
    edges,
    manifestEdges,
    violations: active,
    exceptionCount: policy.exceptions.length,
  };
}
/** Include reverse dependents after source edits; shared root policy changes affect every package. */
export function affectedPackages(
  packages: { name: string; path: string; allows: string[] }[],
  changed: string[],
): string[] {
  const names = new Set(
    packages
      .filter((pkg) => changed.some((file) => file.startsWith(pkg.path + "/")))
      .map((pkg) => pkg.name),
  );
  if (
    changed.some(
      (file) =>
        ["package.json", "bun.lock", "tsconfig.json"].includes(file) ||
        file.startsWith("tooling/"),
    )
  )
    for (const pkg of packages) names.add(pkg.name);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const pkg of packages)
      if (!names.has(pkg.name) && pkg.allows.some((name) => names.has(name))) {
        names.add(pkg.name);
        expanded = true;
      }
  }
  return [...names];
}
