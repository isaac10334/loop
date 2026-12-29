# @loop-kit/workspace

Immutable source snapshots, portable build-provider contracts and checked Git
change requests. No filesystem, credentials, Station state or execution engine.

```ts
import { createSourceSnapshot, createChangeRequest } from '@loop-kit/workspace';
const base = await createSourceSnapshot({ 'src/main.ts': 'export const answer = 1;' });
const next = await createSourceSnapshot({ 'src/main.ts': 'export const answer = 2;' });
const request = await createChangeRequest(base, next, {
  repository: 'example/application', baseCommit: 'a'.repeat(40),
  files: { 'src/main.ts': 'packages/example/src/main.ts' },
});
console.log(request.changes);
```

`createSourceSnapshot` sorts and freezes bounded UTF-8 source and pinned dependency
identities. `validateSourceManifest` validates literal `loop.package.json` / `loop.sources.json`
manifests supporting clean nested relative paths (e.g. `src/scene/camera.ts`) while
rejecting traversal (`..`), escapes, `.git`, and case collisions. Digests are content identity, not signatures or authorization.
`createChangeRequest` requires exact path mappings and a full Git base commit.
`submitChangeRequest` verifies identity/base bytes through an injected authenticated
port; its provider owns retry reconciliation and branch/PR creation, never merging.
Deleting a file is explicit. Unmapped edits, case collisions and protected Git
destinations reject. Source dependency changes require a separate lockfile design.

`createBuildRecipe({ toolchain, task, outputs })` pins a toolchain manifest
by digest, selects a named task and declares exact virtual output paths.
Use its digest as `BuildRequest.recipe`. `createPinnedBuildProvider` verifies the
resolved recipe and snapshot before calling a trusted executor and checks that
its receipt matches the requested inputs and declared outputs. The executor still
owns authorization, isolation, tool installation and verification of artifact bytes.

Use [`routeExecutors`](src/executor-routing.ts) before choosing a builder.
Pass a build request, requirements from the reviewed recipe and snapshot,
host policy and version 1 offers. Inspect `excluded` for each refusal and
stop on an empty `eligible` list. Only a named paired offer can qualify.
The [routing proof](../../specs/toolchain-and-execution-context.md#preview-executor-routes)
compares the same task in Node and offline Chrome.

The [local recipe proof](../../tooling/local-build-recipes-proof.ts) runs two
fixed, dependency-free fixtures through that provider: Rust to LLVM IR and
TypeScript to JavaScript. Build this package first (`bun run --filter
@loop-kit/workspace build`), then use the proof runner from the repository root:

```sh
bun tooling/local-build-recipes-proof.ts pin "$RUSTC" "$BUN" > pins.json
bun tooling/local-build-recipes-proof.ts inspect pins.json
bun tooling/local-build-recipes-proof.ts prove pins.json "$RUSTC" "$BUN"
```

Supply absolute paths to trusted, pre-provisioned executables. Use the running
Bun binary for the bundler. This proof accepts x64 Windows or x64 Linux
with reported glibc and a matching Rust distribution manifest. For Rust use the
actual compiler from `rustup which rustc`, not the rustup shim. Keep the reviewed
pin file outside the checkout for reuse; do not regenerate it to bypass a mismatch.
`inspect` needs only the pins and does not probe or start either compiler. The
proof checks offline rejection, joined cancellation, and exact output and receipt
digests. It does not install tools, run arbitrary project sources, provide an OS
sandbox, or fall back to a remote build.

The foreground owner retains the previous selection's source and receipt, not
its process or grants. `restore(previous.generation)` prepares and verifies a
fresh candidate from the retained artifact without compiling or editing the
draft. The host owns artifact retention and current policy; restore does not
undo external effects or migrate state.

### Submit a local WAT expression

After building the workspace package, run these from the repository root with
Node 22+ and Bun. Omit the expression to run the rejection and cleanup cases.

```sh
bun tooling/foreground-component-proof.ts --guest-wat "i32.const 6 i32.const 7 i32.mul"
bun tooling/foreground-component-proof.ts --guest-wat
```

The [author Component](../../tooling/fixtures/foreground-wat/author.wit) borrows one
builder for an immutable edit. Its only import can queue that exact revision
once. A human or agent supplies data through the same path. The host accepts
up to 512 UTF-8 bytes and 64 tokens of decimal `i32.const`, `i32.add`,
`i32.sub` and `i32.mul`. The expression must leave one value. The generated
`invoke-v1` wrapper returns its four little-endian bytes.

The trusted local host uses jco, checks the core module and Component interface,
and rehashes the staged binary (4 KiB maximum). Only the host can inspect the
in-memory copy. The command returns diagnostics or a digest receipt and drops
the copy on exit. Cancellation, revocation, edits and the 30-second deadline
block late publication. Access collects expired output. The editor keeps its
draft. This fixture grants no WASI, path, process or network access to the
guest. It never runs, registers or activates the output.

The initial substrate is text-only and bounded to 1 MiB / 512 files. It is not yet
an asset database, distributed journal, workflow engine or general Git synchronizer.
Verify with `bun run repo verify workspace` from the repository root.
