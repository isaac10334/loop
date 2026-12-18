/** Support describes a particular implementation. It never grants permission. */
export type SupportStatus = 'supported' | 'experimental' | 'proposed' | 'unsupported' | 'untested';
export interface SupportEntry {
  id: string; version: string; contract: string; wit?: string;
  provider: string; kit: string; platforms: string[]; bindings: string[];
  status: SupportStatus; restrictions: string; authority: string;
  evidence: { kind: 'source-test' | 'recorded-runtime' | 'proposal'; source: string; note: string };
}
export const support: readonly SupportEntry[] = [
  {
    id: '@loop-kit/host', version: '0.1.2', contract: 'TypeScript Host, Scope and Lease API',
    provider: '@loop-kit/host', kit: 'Standalone SDK, browser and headless TypeScript',
    platforms: ['Browser', 'Bun', 'Node ESM'], bindings: ['TypeScript'], status: 'supported',
    restrictions: 'JavaScript cancellation is cooperative. The CLI browser and headless starters use Bun, even though the SDK also runs in Node.',
    authority: 'Scopes manage lifetimes. The provider must check access to each operation.',
    evidence: { kind: 'source-test', source: 'packages/host/test/host.test.ts', note: 'Covers local provider and lease lifetimes.' }
  },
  {
    id: 'loopkit:ui/surfaces', version: '0.1.0', contract: 'Semantic frames and events', wit: 'contracts/ui/wit/surfaces.wit',
    provider: '@loop-kit/host-browser', kit: 'Browser DOM renderer', platforms: ['Chromium browser'],
    bindings: ['TypeScript', 'Rust guest via the separate semantic worker adapter'], status: 'supported',
    restrictions: 'The renderer accepts a subset of semantic elements. Running a Rust guest additionally requires a compatible Component adapter. Other browser engines are untested.',
    authority: 'The host chooses the root. A guest cannot inject HTML or CSS, load arbitrary URLs or access the DOM through this interface.',
    evidence: { kind: 'recorded-runtime', source: 'tooling/host-browser/acceptance.ts', note: 'Chromium keyboard and pointer input, focus and teardown.' }
  },
  {
    id: 'loop:browser/viewport-input', version: '0.1.0', contract: 'Scoped keyboard capture and pointer lock',
    provider: '@loop-kit/host-browser', kit: 'Browser viewport input', platforms: ['Browser'], bindings: ['TypeScript'], status: 'experimental',
    restrictions: 'The browser can refuse pointer lock. The application supplies movement and camera behavior.',
    authority: 'The owner checks its own grants. Revocation and disposal release capture.',
    evidence: { kind: 'source-test', source: 'packages/host-browser/test/viewport-input.test.ts', note: 'Grant denial and input cleanup tests do not establish support in every browser.' }
  },
  {
    id: 'loopkit:ui/surfaces', version: '0.1.0', contract: 'Native semantic bridge', wit: 'contracts/ui/wit/surfaces.wit',
    provider: 'loop-host native_kit and @loop-kit/host-native', kit: 'Private TypeScript native kit', platforms: ['Windows x64'],
    bindings: ['TypeScript with Bun', 'Rust runtime'], status: 'experimental',
    restrictions: 'The --kit native starter needs a reviewed private package, not a public npm install. The TypeScript bridge uses framed JSON for column, row, text, button, input, toggle and select. The WIT interface is for Component guests.',
    authority: 'The trusted coordinator owns the process and window. The bridge denies navigation, popups and network content.',
    evidence: { kind: 'source-test', source: 'packages/host-native/test/index.test.ts', note: 'Protocol tests do not exercise a real Tao/Wry window.' }
  },
  {
    id: 'loop:document-tool/documents', version: '0.1.0', contract: 'Async document reads and revision-checked writes', wit: 'contracts/document-tool/wit/document.wit',
    provider: '@loop-kit/component-polyengine (Polyengine 0.6.7)', kit: 'browser-components profile', platforms: ['Chrome', 'Edge'],
    bindings: ['Rust guest', 'TypeScript host'], status: 'experimental',
    restrictions: 'Use the reviewed world, artifact and translation. Limits on decoded values do not bound canonical pre-lift allocation. Other engines are untested.',
    authority: 'The host checks identity, generation and read or write rights on every use. No ambient file or network access.',
    evidence: { kind: 'recorded-runtime', source: 'tooling/host-browser/acceptance.ts', note: 'Document and semantic guest checks cover the tested artifacts, not arbitrary untrusted Components.' }
  },
  {
    id: 'loop:document-tool/documents', version: '0.1.0', contract: 'Async document reads and revision-checked writes', wit: 'contracts/document-tool/wit/document.wit',
    provider: 'loop-host document_runtime with Wasmtime 48', kit: 'Rust document adapter', platforms: ['Windows x64'],
    bindings: ['Rust guest', 'Rust host'], status: 'experimental',
    restrictions: 'A separate adapter from the desktop notes starter. Cancellation cannot undo a committed write. Check the revision before retrying.',
    authority: 'The host checks generation and rights on each use. Fuel limits bound work but do not grant access.',
    evidence: { kind: 'source-test', source: 'crates/loop-host/src/document_runtime/tests.rs', note: 'Guest tests require built artifacts. Headless checks do not verify a window.' }
  },
  {
    id: 'loopkit:app/notes', version: '0.1.0', contract: 'Application notes store', wit: 'contracts/application/wit/application.wit',
    provider: 'loop-host application runtime', kit: 'Desktop application (loop.toml)', platforms: ['Windows x64'],
    bindings: ['Rust guest (async)', 'TypeScript guest (synchronous ABI)'], status: 'supported',
    restrictions: 'Use --template desktop --language rust for the Rust starter. Its window needs WebView2. Running actions with --headless does not start a TypeScript service.',
    authority: 'The default note is read-only. A write needs an explicit writable grant.',
    evidence: { kind: 'recorded-runtime', source: 'crates/loop-host/src/lib.rs', note: 'Headless actions report refused writes in the returned view, even when the process exits successfully.' }
  },
  {
    id: 'loopkit:game/simulation', version: '0.1.0', contract: 'Fixed-step commands, snapshots and restore', wit: 'contracts/game/wit/game.wit',
    provider: 'Embedded Rust game host in the Windows CLI', kit: 'game-app and authored-game', platforms: ['Windows x64'],
    bindings: ['Rust guest', 'Rust host'], status: 'experimental',
    restrictions: 'The game starter selects game-app. Headless trace replay checks state, not pixels. A checkpoint must match the scope, Component and brush.',
    authority: 'The guest exports simulation operations. The host supplies commands and owns checkpoint files. The guest gets no filesystem access.',
    evidence: { kind: 'source-test', source: 'crates/loop-cli/tests/authored_game.rs', note: 'Replay tests compare restored state and reject a different scope.' }
  },
  {
    id: 'loopkit:game/viewport', version: '0.1.0', contract: 'Input snapshots, camera, lighting and indexed mesh revisions', wit: 'contracts/game/wit/game.wit',
    provider: 'Embedded Rust game host in the Windows CLI', kit: 'authored-game only', platforms: ['Windows x64'],
    bindings: ['Rust guest', 'Rust host'], status: 'experimental',
    restrictions: 'Export both simulation and viewport. The original game-app uses the sample renderer. A native window or offscreen capture requires hardware Vulkan.',
    authority: 'The host validates frames and owns GPU buffers. The guest cannot access the device or submit shaders.',
    evidence: { kind: 'source-test', source: 'crates/loop-cli/tests/authored_game.rs', note: 'Window, offscreen capture and interaction replay have separate hardware tests.' }
  },
  {
    id: 'platform:dom/raw-access', version: 'none', contract: 'Arbitrary guest DOM access', provider: 'none', kit: 'Browser guest',
    platforms: ['Browser'], bindings: [], status: 'unsupported',
    restrictions: 'Only trusted host adapters can use the DOM directly.', authority: 'No guest DOM grant is defined.',
    evidence: { kind: 'source-test', source: 'packages/host-browser/test/dom.test.ts', note: 'The renderer validates semantic frames.' }
  },
];

export type CapabilityHost = 'browser' | 'rust-desktop' | 'headless';
export type CapabilityStatus = SupportStatus | 'application-owned';
export interface CapabilityHostSupport {
  readonly status: CapabilityStatus;
  readonly note: string;
}
export interface EngineCapability {
  readonly id: string;
  readonly name: string;
  readonly area: string;
  readonly hosts: Readonly<Record<CapabilityHost, CapabilityHostSupport>>;
  readonly evidence: string;
}
const host = (status: CapabilityStatus, note: string): CapabilityHostSupport => ({ status, note });
const all = (status: CapabilityStatus, note: string): Readonly<Record<CapabilityHost, CapabilityHostSupport>> => ({ browser: host(status, note), 'rust-desktop': host(status, note), headless: host(status, note) });

/** Each status applies only to the adapter described beside it. */
export const capabilityMatrix: readonly EngineCapability[] = [
  { id: 'application-lifecycle', name: 'Application lifecycle', area: 'Runtime', hosts: {
    browser: host('supported', 'Each browser launch gets a fresh host and scope. Await disposal before starting again.'),
    'rust-desktop': host('experimental', 'The desktop starter runs application actions. The game host runs a separate simulation and viewport.'),
    headless: host('experimental', 'The Bun service stays active until stopped. Rust actions and game replay normally exit when their input ends.')
  }, evidence: 'packages/host-browser/src/index.ts; packages/host/src/kits/headless.ts; crates/loop-cli/src/main.rs' },
  { id: 'browser-host', name: 'Browser host', area: 'Host', hosts: {
    browser: host('supported', 'The browser starter uses Bun for configuration and bundling. The application runs in the browser.'),
    'rust-desktop': host('unsupported', 'A WebView2 desktop window does not run the browser starter.'),
    headless: host('unsupported', 'The TypeScript service has no browser or DOM renderer.')
  }, evidence: 'packages/host-browser/README.md; docs/public/quickstart.md' },
  { id: 'rust-desktop-host', name: 'Rust desktop host', area: 'Host', hosts: {
    browser: host('unsupported', 'The browser adapter cannot open a Rust desktop window.'),
    'rust-desktop': host('experimental', 'Windows x64: --template desktop uses WebView2. The game template uses wgpu with hardware Vulkan. Neither requires the private TypeScript native kit.'),
    headless: host('untested', 'A headless run cannot verify window behavior.')
  }, evidence: 'docs/public/native.md; crates/loop-cli/WINDOWS.md' },
  { id: 'headless-host', name: 'Headless host', area: 'Host', hosts: {
    browser: host('untested', 'Automating a browser does not test the renderer-free service kit.'),
    'rust-desktop': host('experimental', 'Use --headless for Rust application actions or game replay without a window.'),
    headless: host('experimental', 'The --kit headless starter runs trusted TypeScript with Bun. It supports run, dev, stop and restart, without source watching or a standalone build.')
  }, evidence: 'packages/host/test/headless.test.ts; docs/public/cli.md' },
  { id: 'webgpu-compute-rendering', name: 'WebGPU compute and rendering', area: 'GPU', hosts: {
    browser: host('application-owned', 'The application supplies shaders and pipelines. The browser adapter can manage a device.'),
    'rust-desktop': host('experimental', 'The game viewport renders with wgpu. It does not expose a portable WebGPU or compute API to guests.'),
    headless: host('experimental', 'Offscreen game capture uses the Vulkan renderer without a window. Ordinary state replay needs no GPU.')
  }, evidence: 'packages/host-browser/src/gpu.ts; crates/loop-cli/src/game_host/offscreen.rs' },
  { id: 'gpu-resources', name: 'GPU resource ownership', area: 'GPU', hosts: {
    browser: host('experimental', 'The host passes its GPU interface to createGpuSession. The session owns one device, tracked buffers, textures and query sets, and its canvas configuration.'),
    'rust-desktop': host('experimental', 'The game host validates uploaded meshes and releases buffers with the viewport. A new viewport starts without resident resources.'),
    headless: host('experimental', 'The offscreen game renderer owns its targets and readback buffers. The Bun service kit supplies no GPU provider.')
  }, evidence: 'packages/host-browser/src/gpu.ts; packages/host-browser/test/gpu.test.ts; crates/loop-cli/src/game_host/scene_gpu.rs; crates/loop-cli/src/game_host/readback.rs' },
  { id: 'simulation-clocks', name: 'Simulation clocks', area: 'Simulation', hosts: {
    browser: host('application-owned', 'Choose how to advance the simulation. Browser frame times are not a Loop simulation clock.'),
    'rust-desktop': host('experimental', 'The game host sends fixed-step commands. The guest reports its tick. The authored viewport also receives elapsed milliseconds with live input.'),
    headless: host('experimental', 'Rust game replay steps through a trace. It does not reproduce wall-clock pacing or supply a clock to Bun services.')
  }, evidence: 'contracts/game/wit/game.wit; crates/loop-cli/src/game_host/mod.rs' },
  { id: 'spatial-fields-grids', name: 'Spatial fields and grids', area: 'Simulation', hosts: all('proposed', 'Supply your own spatial model. UI grid layout does not model a simulation field.'), evidence: 'docs/public/roadmap.md' },
  { id: 'adaptive-scheduling', name: 'Adaptive scheduling', area: 'Simulation', hosts: all('proposed', 'The application chooses how to schedule simulation work. Task groups manage lifetime, not simulation rates.'), evidence: 'docs/public/roadmap.md; packages/host/LIFECYCLE.md' },
  { id: 'deterministic-rng', name: 'Deterministic random number generation', area: 'Simulation', hosts: all('application-owned', 'If replay depends on randomness, supply a seeded generator and preserve its state. A repeatable input trace alone is insufficient.'), evidence: 'contracts/game/wit/game.wit defines no random source.' },
  { id: 'checkpoints', name: 'Simulation checkpoints', area: 'Simulation', hosts: {
    browser: host('application-owned', 'The application defines the schema and storage. The TypeScript createCheckpointStore helper can roll back owned state, not external I/O.'),
    'rust-desktop': host('experimental', 'A Rust game can restore a scoped checkpoint. Rebuild the viewport mesh after restore: the checkpoint contains simulation state, not GPU buffers.'),
    headless: host('experimental', 'Use --save-checkpoint during game replay. Resume with --checkpoint and the same scope, Component and brush. This does not snapshot a Bun process.')
  }, evidence: 'crates/loop-cli/src/game_host/mod.rs; packages/host/src/attenuation.ts' },
  { id: 'typed-events-dataflow', name: 'Typed events and dataflow', area: 'Dataflow', hosts: all('application-owned', 'Semantic UI events and method descriptors have defined shapes. The application connects producers and subscribers and enforces delivery policy.'), evidence: 'packages/ui/README.md; packages/capabilities/README.md' },
  { id: 'instrumentation', name: 'Instrumentation', area: 'Observability', hosts: {
    browser: host('experimental', 'Inspect host resources or update a bounded live readout. The application supplies the measurements.'),
    'rust-desktop': host('experimental', 'Authored game profiles separate capture costs from frame timings. CPU presentation time is not display latency.'),
    headless: host('experimental', 'Game replay reports step and restore fuel separately. Fuel measures guest work, not wall time.')
  }, evidence: 'packages/host-browser/README.md; crates/loop-cli/WINDOWS.md' },
  { id: 'component-loading', name: 'Component loading', area: 'Components', hosts: {
    browser: host('experimental', 'Use the separate Polyengine worker adapter for reviewed document or semantic guests, or import-free string and byte calls.'),
    'rust-desktop': host('experimental', 'The Rust application, document and game runtimes accept different worlds. Check the guest imports and exports before choosing a host.'),
    headless: host('experimental', 'The Rust CLI also accepts custom WIT worlds with --headless --wit-input. These calls are synchronous and data-only, without host imports or resource handles.')
  }, evidence: 'packages/component-polyengine/README.md; crates/loop-cli/src/typed_world/mod.rs; docs/public/compatibility.md' },
  { id: 'permissions', name: 'Permissions and grants', area: 'Trust', hosts: {
    browser: host('experimental', 'Document access and viewport input have separate grants. A TypeScript scope alone authorizes neither.'),
    'rust-desktop': host('experimental', 'The notes starter defaults to read-only. The document adapter checks rights and generation on each operation.'),
    headless: host('experimental', 'Rust actions still check grants. Trusting a Bun configuration runs code with your user permissions, outside a sandbox.')
  }, evidence: 'packages/host/LIFECYCLE.md; crates/loop-host/src/document_runtime/policy.rs; docs/public/native.md' },
  { id: 'input', name: 'Input', area: 'Interaction', hosts: {
    browser: host('supported', 'The DOM adapter handles keyboard and pointer events. Pointer lock requires a separate viewport input grant and browser approval.'),
    'rust-desktop': host('experimental', 'The authored game viewport sends key and pointer snapshots to the guest. Escape or loss of focus releases capture.'),
    headless: host('experimental', 'Replay a Rust game trace or verify a recorded interaction. Verifying captured pixels requires hardware Vulkan.')
  }, evidence: 'packages/host-browser/src/viewport-input.ts; crates/loop-cli/src/game_host/input.rs; crates/loop-cli/src/game_host/interaction.rs' },
  { id: 'semantic-ui', name: 'Semantic UI', area: 'Interaction', hosts: {
    browser: host('supported', 'The DOM adapter retains controls by key and type. Changing the control type replaces the node.'),
    'rust-desktop': host('experimental', 'Desktop application views, the game HUD and the private TypeScript bridge each support a different subset. Check the selected adapter.'),
    headless: host('experimental', 'The TypeScript recording adapter captures semantic frames, not pixels. Game capture is a separate renderer.')
  }, evidence: 'packages/ui/README.md; packages/host-browser/README.md; contracts/application/wit/application.wit; crates/loop-cli/src/game_host/semantic_hud.rs' },
  { id: 'solver-coupling', name: 'Solver coupling', area: 'Simulation', hosts: all('proposed', 'Applications that combine solvers must define their own exchange format and update order.'), evidence: 'The simulation interface in contracts/game/wit/game.wit defines no solver protocol.' },
  { id: 'network', name: 'Network', area: 'I/O', hosts: all('application-owned', 'The trusted host chooses network adapters and access policy. Running a guest does not give it an arbitrary network connection.'), evidence: 'docs/public/compatibility.md; packages/host/README.md' },
  { id: 'schema-contract-ir', name: 'Schema and contract IR', area: 'Contracts', hosts: {
    browser: host('experimental', 'The SDK describes capability methods as data. Applications still validate inputs and implementations.'),
    'rust-desktop': host('experimental', 'WIT identifies the interfaces of a particular world. The host determines which worlds it can run.'),
    headless: host('experimental', 'The CLI checks custom WIT calls against a restricted set of data types. It does not turn a schema into a host provider.')
  }, evidence: 'packages/capabilities/README.md; crates/loop-cli/src/typed_world/mod.rs' },
  { id: 'labeled-multistream-audio-turn-taking', name: 'Labeled multistream audio and turn-taking', area: 'Audio', hosts: all('application-owned', 'Supply the audio transport and speaker labels. Decide who can interrupt playback and whose audio may be recorded.'), evidence: 'docs/public/roadmap.md' },
];

const legend: Readonly<Record<CapabilityStatus, string>> = {
  supported: 'Implemented and tested for the named host and use case.',
  experimental: 'An implementation exists with important limits. Check the adapter and evidence.',
  proposed: 'A possible direction, with no implementation promised.',
  'application-owned': 'Your application supplies the behavior and controls access.',
  unsupported: 'This profile does not provide the feature.',
  untested: 'The available checks do not establish this behavior.'
};
function cell(value: string): string { return value.replaceAll('|', '\\|').replaceAll('\n', ' '); }

export function supportMarkdown(): string {
  const summary = support.map(entry => {
    const identity = entry.version === 'none' ? entry.id : `${entry.id}@${entry.version}`;
    return `| \`${identity}\` | ${entry.kit} | ${entry.platforms.join(', ')} | **${entry.status}** |`;
  });
  const details = support.map(entry => `## ${entry.id} · ${entry.kit}

| Field | Value |
| --- | --- |
| Contract/version | ${entry.contract} · ${entry.version} |
| Status | **${entry.status}** |
| Implementation | ${entry.provider} |
| Platforms | ${entry.platforms.join(', ')} |
| Language bindings | ${entry.bindings.join(', ') || 'None'} |
| WIT | ${entry.wit ? `[Source](../../${entry.wit})` : 'No WIT interface for this entry'} |
| Restrictions | ${entry.restrictions} |
| Authority | ${entry.authority} |
| Evidence | ${entry.evidence.kind}: [source](../../${entry.evidence.source}). ${entry.evidence.note} |
`);
  return `${capabilityMarkdown()}
## API support at a glance

For a runnable example, choose a [browser app, Bun service or Rust game](quickstart.md) or a [Rust desktop application](native.md).

| API / contract | Host kit | Platforms | Status |
| --- | --- | --- | --- |
${summary.join('\n')}

${details.join('\n')}`;
}

function capabilityMarkdown(): string {
  return `## Engine capability roadmap and support matrix

**Rust desktop** covers the WebView2 application and the separate Vulkan game viewport. **Headless** includes Rust runs without a window and the Bun service kit. Check the notes below the table to see which one implements a feature. Browser platform API availability alone does not establish Loop support.

| State | Meaning |
| --- | --- |
${Object.entries(legend).map(([state, meaning]) => `| **${state}** | ${meaning} |`).join('\n')}

| Capability | Browser | Rust desktop | Headless | Area |
| --- | --- | --- | --- | --- |
${capabilityMatrix.map(item => `| ${cell(item.name)} | **${item.hosts.browser.status}** | **${item.hosts['rust-desktop'].status}** | **${item.hosts.headless.status}** | ${cell(item.area)} |`).join('\n')}

### Capability boundaries

${capabilityMatrix.map(item => `#### ${item.name}\n\n- **Browser · ${item.hosts.browser.status}:** ${item.hosts.browser.note}\n- **Rust desktop · ${item.hosts['rust-desktop'].status}:** ${item.hosts['rust-desktop'].note}\n- **Headless · ${item.hosts.headless.status}:** ${item.hosts.headless.note}\n- **Evidence:** ${item.evidence}\n`).join('\n')}
`;
}
