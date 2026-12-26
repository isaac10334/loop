import { describe, test, expect } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspect, affectedPackages, type Policy } from "./architecture";
function fixture(a: string, b = "", dependencies: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "loop-architecture-"));
  const policy: Policy = {
    version: 1,
    exceptionLimit: 0,
    exceptions: [],
    layers: {
      contracts: [],
      domain: ["contracts"],
      application: ["contracts", "domain"],
      composition: ["contracts", "domain", "application"],
    },
    packages: {
      "@fixture/a": {
        path: "packages/a",
        owner: "test",
        role: "domain",
        allows: [],
      },
      "@fixture/b": {
        path: "packages/b",
        owner: "test",
        role: "contracts",
        allows: [],
      },
    },
  };
  for (const [name, source] of [
    ["a", a],
    ["b", b],
  ]) {
    const path = join(root, "packages", name!);
    mkdirSync(join(path, "src"), { recursive: true });
    writeFileSync(join(path, "src", "index.ts"), source!);
    writeFileSync(
      join(path, "package.json"),
      JSON.stringify({
        name: "@fixture/" + name,
        dependencies: name === "a" ? dependencies : {},
        exports: { ".": "./src/index.ts" },
      }),
    );
    writeFileSync(
      join(path, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" },
      }),
    );
  }
  return {
    root,
    policy,
    check: () => inspect(root, policy).violations,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
function repository(files: Record<string, string>) {
  const f = fixture("");
  f.policy.packages["@fixture/a"]!.role = "composition";
  try {
    for (const [path, source] of Object.entries(files)) {
      const file = join(f.root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, source);
    }
    return f.check();
  } finally {
    f.dispose();
  }
}

test("rejects React module edges in outer packages, JS, tooling, starters and examples", () => {
  const findings = repository({
    "packages/a/src/index.ts": `export type { Node } from 'react';`,
    "packages/b/adapter.cjs": `require('react-dom/server');`,
    "examples/demo/main.mts": "import(`react/jsx-runtime`);",
    "crates/loop-cli/templates/typescript/build.mjs": `export * from 'react-dom/client';`,
    "tooling/build.cts": `import dom = require('react-dom'); type T = import('react/test').T;`,
    "site/index.js": `import 'npm:react@19';`,
  });
  expect(findings.filter(v => v.rule === "no-react").map(v => v.target).sort()).toEqual([
    "npm:react@19", "react", "react-dom", "react-dom/client", "react-dom/server", "react/jsx-runtime", "react/test",
  ]);
});

test("resolves TS path aliases by package identity under the importing config", () => {
  const findings = repository({
    "examples/demo/tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "ui/*": ["./engine/*"] } } }),
    "examples/demo/engine/package.json": JSON.stringify({ name: "react-dom" }),
    "examples/demo/engine/client.ts": "export {};",
    "examples/demo/src/app.ts": `import 'ui/client';`,
  });
  expect(findings).toMatchObject([{ rule: "no-react", target: "ui/client" }]);
});

test("does not require installed modules to detect React path aliases", () => {
  expect(repository({
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "view/*": ["./node_modules/react/*"] } } }),
    "tooling/demo.ts": `import 'view/jsx-runtime';`,
  })).toMatchObject([{ rule: "no-react", target: "view/jsx-runtime" }]);
});

test("checks automatic JSX runtime and honors non-React import sources", () => {
  const findings = repository({
    "examples/tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react-jsxdev" } }),
    "examples/app.tsx": "export default <div/>;",
    "examples/other.jsx": "/** @jsxImportSource preact */\nexport default <div/>;",
    "tooling/page.tsx": "/** @jsxImportSource react */\nexport default <>hello</>;",
  });
  expect(findings.map(v => v.target).sort()).toEqual(["react/jsx-dev-runtime", "react/jsx-runtime"]);
});

test("checks dependency fields independently, including npm aliases without installs", () => {
  const findings = repository({
    "package.json": JSON.stringify({ devDependencies: { ui: "npm:react@19" } }),
    "packages/a/package.json": JSON.stringify({ name: "@fixture/a", dependencies: { react: "*" },
      optionalDependencies: { dom: "npm:react-dom@^19" }, peerDependencies: { "react-dom": "*" } }),
    "starters/basic/package.json": JSON.stringify({ bundledDependencies: ["react"] }),
  });
  expect(findings.map(v => v.target).sort()).toEqual([
    "bundledDependencies.react", "dependencies.react", "devDependencies.ui", "optionalDependencies.dom", "peerDependencies.react-dom",
  ]);
});

test("locked indirect resolutions are checked by package identity, not alias key or optional peer metadata", () => {
  const findings = repository({
    "bun.lock": `{"packages": {
      "adapter/ui": ["react-dom@19.0.0", "", {}],
      "other": ["other@1.0.0", "", {"peerDependencies":{"react":"*"}}],
    }}`,
  });
  expect(findings).toMatchObject([{file:"bun.lock", rule:"no-react", target:"react-dom@19.0.0"}]);
});

test("ignores prose, fixtures, outputs, downstream code and similarly named dependencies", () => {
  expect(repository({
    "docs/snippet.ts": `import 'react';`,
    "examples/fixtures/package.json": `{"dependencies":{"react":"*"}}`,
    "downstream/app.js": `require('react-dom');`,
    "site/dist/app.js": `import 'react';`,
    "target/app.ts": `import 'react';`,
    "tooling/check.test.ts": `import 'react';`,
    "tooling/check.ts": `// import 'react';\nconst sample = "require('react')"; import 'preact'; import 'reactive';`,
    "package.json": JSON.stringify({ dependencies: { ui: "npm:react-dom-server@1", "react-router": "*" } }),
  })).toEqual([]);
});

test("tool shutdown observes failure; synchronous cleanup and handled promises are allowed", () => {
  const findings = repository({
    "tooling/server.ts": `process.once('SIGINT', () => void server.dispose());`,
    "tooling/browser.ts": `void handle.cancel(); void handle.revoke().catch(report); handle.dispose();`,
    "tooling/check.ts": `async function close() { await handle.dispose(); }`,
  });
  expect(findings.map(v => [v.rule, v.target]).sort()).toEqual([
    ["discarded-cleanup", "cancel"], ["discarded-cleanup", "dispose"],
  ]);
});

test("resolve constant and conditional dynamic imports without running user code", () => {
  const findings = repository({
    "examples/demo/app.ts": `const lib = 'react-dom/client'; void import(lib);`,
    "tooling/dev.ts": `import(dev ? 'react/jsx-dev-runtime' : 'preact');`,
    "tooling/chrome.mjs": `import(process.env.RUNTIME);`,
  });
  expect(findings.map(v => v.target).sort()).toEqual(["react-dom/client", "react/jsx-dev-runtime"]);
});

test("unjoined async work is also rejected outside workspace graph roots", () => {
  expect(repository({ "scripts/run.js": `items.forEach(async item => work(item));` }))
    .toMatchObject([{ rule: "async-for-each" }]);
});

describe("architecture rejection fixtures", () => {
  for (const [name, source, rules] of [
    [
      "undeclared forbidden edge",
      `import '@fixture/b';`,
      ["undeclared", "package-edge"],
    ],
    [
      "relative private import",
      `export * from '../../b/src/index';`,
      ["private-import", "undeclared", "package-edge"],
    ],
    ["deep import", `import '@fixture/b/src/index';`, ["private-import"]],
    ["dynamic import", `const path='x'; import(path);`, ["unresolved-dynamic"]],
    ["browser singleton", `document.title='bad';`, ["browser-global"]],
    ["effect", `useEffect(sync, []);`, ["effect-hook"]],
    ["aliased effect", `import { useEffect as sync } from 'react'; sync(load);`, ["effect-hook"]],
    ["layout effect", `React.useLayoutEffect(sync);`, ["effect-hook"]],
    ["insertion effect", `hooks['useInsertionEffect'](sync);`, ["effect-hook"]],
    ["ignored rejection", `new Promise(async resolve => resolve(await work()));`, ["async-executor"]],
    ["unjoined work", `items.forEach(async function(item) { await work(item); });`, ["async-for-each"]],
    ["platform dependency", `import fs from 'node:fs';`, ["portable-layer"]],
  ] as const)
    test(name, () => {
      const f = fixture(source);
      try {
        const actual = f.check().map((item) => item.rule);
        for (const rule of rules) expect(actual).toContain(rule);
      } finally {
        f.dispose();
      }
    });
  test("permits joined work, synchronous executors and hook names in data", () => {
    const f = fixture(`
      const labels = ["useEffect", "useLayoutEffect"];
      labels.forEach(label => log(label));
      async function load() {
        await Promise.all(labels.map(async label => read(label)));
        await new Promise(resolve => subscribe(resolve));
      }
    `);
    try {
      expect(f.check()).toEqual([]);
    } finally {
      f.dispose();
    }
  });
  test("type-only cycles", () => {
    const f = fixture(
      `import type {B} from '../../b/src/index'; export type A=B;`,
      `import type {A} from '../../a/src/index'; export type B=A;`,
    );
    try {
      expect(f.check().map((item) => item.rule)).toContain("package-cycle");
    } finally {
      f.dispose();
    }
  });
  test("upward internal dependency", () => {
    const f = fixture(`import './composition/start';`);
    try {
      mkdirSync(join(f.root, "packages/a/src/composition"));
      writeFileSync(
        join(f.root, "packages/a/src/composition/start.ts"),
        "export {};",
      );
      expect(f.check().map((item) => item.rule)).toContain("layer-edge");
    } finally {
      f.dispose();
    }
  });
  test("declared public dynamic import allowed", () => {
    const f = fixture(`import('@fixture/b');`, "", { "@fixture/b": "*" });
    f.policy.packages["@fixture/a"]!.allows = ["@fixture/b"];
    try {
      expect(f.check()).toEqual([]);
    } finally {
      f.dispose();
    }
  });
  test("exceptions cannot silently grow", () => {
    const f = fixture("");
    f.policy.exceptions.push({
      file: "x",
      target: "x",
      rule: "x",
      owner: "x",
      reason: "x",
    });
    try {
      expect(f.check().map((item) => item.rule)).toContain("exception-budget");
    } finally {
      f.dispose();
    }
  });
});

test("changed contracts include transitive dependents", () => {
  const packages = [
    { name: "contracts", path: "packages/contracts", allows: [] },
    { name: "runtime", path: "packages/runtime", allows: ["contracts"] },
    { name: "sdk", path: "packages/sdk", allows: ["runtime"] },
    { name: "independent", path: "packages/other", allows: [] },
  ];
  expect(
    affectedPackages(packages, ["packages/contracts/src/index.ts"]),
  ).toEqual(["contracts", "runtime", "sdk"]);
  expect(affectedPackages(packages, ["packages/other/src/index.ts"])).toEqual([
    "independent",
  ]);
});
test("manifest-only cycles fail without a source import", () => {
  const f = fixture("", "", { "@fixture/b": "*" });
  try {
    const path = join(f.root, "packages/b/package.json");
    writeFileSync(
      path,
      JSON.stringify({
        name: "@fixture/b",
        dependencies: { "@fixture/a": "*" },
        exports: { ".": "./src/index.ts" },
      }),
    );
    expect(f.check().map((item) => item.rule)).toContain("package-cycle");
  } finally {
    f.dispose();
  }
});

test("browser globals respect lexical scope", () => {
  const f = fixture(
    `function injected(window: {x:number}) { return window.x; } window.location.href;`,
  );
  try {
    expect(
      f.check().filter((item) => item.rule === "browser-global"),
    ).toHaveLength(1);
  } finally {
    f.dispose();
  }
});
test("injected document parameter is portable", () => {
  const f = fixture(
    `export function render(document: string) { return document; }`,
  );
  try {
    expect(f.check()).toEqual([]);
  } finally {
    f.dispose();
  }
});
test("explicit globalThis browser access is rejected", () => {
  const f = fixture(`globalThis.document.title;`);
  try {
    expect(f.check().map((item) => item.rule)).toContain("browser-global");
  } finally {
    f.dispose();
  }
});
test("stale migration exception is rejected", () => {
  const f = fixture("");
  f.policy.exceptionLimit = 1;
  f.policy.exceptions.push({
    file: "packages/a/src/index.ts",
    target: "document",
    rule: "browser-global",
    owner: "test",
    reason: "migration",
  });
  try {
    expect(f.check().map((item) => item.rule)).toContain("stale-exception");
  } finally {
    f.dispose();
  }
});
test("workspace packages must have a policy owner", () => {
  const f = fixture("");
  writeFileSync(
    join(f.root, "package.json"),
    JSON.stringify({ workspaces: ["packages/*"] }),
  );
  delete f.policy.packages["@fixture/b"];
  try {
    expect(f.check().map((item) => item.rule)).toContain("unowned-package");
  } finally {
    f.dispose();
  }
});
test("alias imports resolve through package tsconfig", () => {
  const f = fixture(`import '@/other';`);
  writeFileSync(
    join(f.root, "packages/a/tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        moduleResolution: "NodeNext",
        baseUrl: ".",
        paths: { "@/*": ["./src/*"] },
      },
    }),
  );
  writeFileSync(join(f.root, "packages/a/src/other.ts"), "export {};");
  try {
    expect(f.check()).toEqual([]);
  } finally {
    f.dispose();
  }
});
test("symlink imports retain real target ownership", () => {
  const f = fixture(`import './linked/index';`);
  symlinkSync(
    join(f.root, "packages/b/src"),
    join(f.root, "packages/a/src/linked"),
    "junction",
  );
  try {
    expect(f.check().map((item) => item.rule)).toContain("private-import");
  } finally {
    f.dispose();
  }
});
test("duplicate source violations produce one diagnostic", () => {
  const f = fixture(`document.title; document.title;`);
  try {
    expect(
      f.check().filter((item) => item.rule === "browser-global"),
    ).toHaveLength(1);
  } finally {
    f.dispose();
  }
});

test("internal type-only cycles require an exact reviewed edge set", () => {
  const f = fixture(`import type {B} from './other'; export type A=B;`);
  try {
    writeFileSync(
      join(f.root, "packages/a/src/other.ts"),
      `import type {A} from './index'; export type B=A;`,
    );
    const cycle = f.check().find((item) => item.rule === "module-cycle")!;
    expect(cycle).toBeDefined();
    f.policy.exceptions = [
      {
        file: cycle.file,
        target: cycle.target,
        rule: cycle.rule,
        owner: "test",
        reason: "migration",
      },
    ];
    f.policy.exceptionLimit = 1;
    expect(f.check()).toEqual([]);
    writeFileSync(
      join(f.root, "packages/a/src/other.ts"),
      `import type {A} from './index'; import './third'; export type B=A;`,
    );
    writeFileSync(join(f.root, "packages/a/src/third.ts"), `import './index';`);
    expect(f.check().some((item) => item.rule === "module-cycle")).toBe(true);
    expect(f.check().some((item) => item.rule === "stale-exception")).toBe(
      true,
    );
  } finally {
    f.dispose();
  }
});
