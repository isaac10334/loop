import { describe, expect, test } from 'bun:test';
import { capabilityMatrix, support, supportMarkdown, type CapabilityStatus } from './support';

const requestedIds = [
  'application-lifecycle', 'browser-host', 'rust-desktop-host', 'headless-host',
  'webgpu-compute-rendering', 'gpu-resources', 'simulation-clocks', 'spatial-fields-grids',
  'adaptive-scheduling', 'deterministic-rng', 'checkpoints', 'typed-events-dataflow',
  'instrumentation', 'component-loading', 'permissions', 'input', 'semantic-ui',
  'solver-coupling', 'network', 'schema-contract-ir',
  'labeled-multistream-audio-turn-taking',
];
const statuses = new Set<CapabilityStatus>(['supported', 'experimental', 'proposed', 'application-owned', 'unsupported', 'untested']);

describe('engine capability support matrix', () => {
  test('contains each requested stable capability id exactly once', () => {
    expect(capabilityMatrix.map(({ id }) => id).sort()).toEqual([...requestedIds].sort());
    expect(new Set(capabilityMatrix.map(({ id }) => id)).size).toBe(capabilityMatrix.length);
  });

  test('has a valid, separately stated state and evidence for each host profile', () => {
    for (const capability of capabilityMatrix) {
      expect(capability.evidence.length).toBeGreaterThan(0);
      for (const profile of ['browser', 'rust-desktop', 'headless'] as const) {
        expect(statuses.has(capability.hosts[profile].status)).toBe(true);
        expect(capability.hosts[profile].note.length).toBeGreaterThan(0);
      }
    }
  });

  test('keeps game replay, viewport and TypeScript checkpoint limits distinct', () => {
    const clocks = capabilityMatrix.find(item => item.id === 'simulation-clocks')!.hosts;
    expect(clocks.browser.status).toBe('application-owned');
    expect(clocks['rust-desktop'].note).toContain('fixed-step');
    expect(clocks.headless.note).toContain('trace');
    const checkpoints = capabilityMatrix.find(item => item.id === 'checkpoints')!.hosts;
    expect(checkpoints.browser.note).toContain('createCheckpointStore');
    expect(checkpoints.browser.note).toContain('not external I/O');
    expect(checkpoints.headless.note).toContain('scope, Component and brush');
    expect(checkpoints['rust-desktop'].note).toContain('not GPU buffers');
    for (const hosts of [clocks, checkpoints]) {
      expect(hosts['rust-desktop'].status).toBe('experimental');
      expect(hosts.headless.status).toBe('experimental');
    }
    const simulation = support.find(item => item.id === 'loopkit:game/simulation')!;
    const viewport = support.find(item => item.id === 'loopkit:game/viewport')!;
    expect(simulation.kit).toBe('game-app and authored-game');
    expect(viewport.kit).toBe('authored-game only');
    expect(viewport.authority).toContain('cannot access the device');
    expect(viewport.restrictions).toContain('hardware Vulkan');
  });

  test('uses the actual WIT package, version and interface for each linked contract', async () => {
    for (const { id, version, wit } of support) {
      if (!wit) continue;
      const source = await Bun.file(`${import.meta.dir}/../${wit}`).text();
      const [namespace, name] = id.split('/');
      expect(source).toContain(`package ${namespace}@${version};`);
      expect(source).toContain(`interface ${name} {`);
    }
  });

  test('qualifies private adapters and keeps audio policy application-owned in public output', () => {
    const bridge = support.find(item => item.provider.includes('@loop-kit/host-native'))!;
    expect(bridge.kit).toContain('Private TypeScript');
    expect(bridge.restrictions).toContain('not a public npm install');
    expect(support.find(item => item.id === 'loopkit:app/notes')!.restrictions).toContain('--template desktop --language rust');
    const audio = capabilityMatrix.find(item => item.area === 'Audio')!;
    expect(audio.name).toBe('Labeled multistream audio and turn-taking');
    expect(Object.values(audio.hosts).every(value => value.status === 'application-owned')).toBe(true);
    expect(supportMarkdown()).toContain(audio.name);
    expect(JSON.stringify({ support, capabilityMatrix })).not.toMatch(/\bLK-\d+|\b\d{4}-\d{2}-\d{2}\b/i);
  });

  test('describes the GPU adapters without promising a general WebGPU service', () => {
    for (const item of capabilityMatrix.filter(({ id }) => id.includes('gpu'))) {
      expect(item.hosts.browser.status).not.toBe('supported');
      expect(item.hosts['rust-desktop'].status).not.toBe('supported');
      expect(item.hosts.headless.status).not.toBe('supported');
    }
    const markdown = supportMarkdown();
    expect(markdown).toContain('Engine capability roadmap and support matrix');
    expect(markdown).toContain('**application-owned**');
    expect(markdown).toContain('**proposed**');
    expect(markdown).toContain('Browser platform API availability alone does not establish Loop support.');
  });

  test('preserves the original structured catalog and its JSON field shape', () => {
    expect(support.some(({ id }) => id === '@loop-kit/host')).toBe(true);
    expect(support.some(({ id }) => id === 'platform:dom/raw-access')).toBe(true);
    const oldEntry = support[0]!;
    expect(Object.keys(oldEntry).sort()).toEqual(['authority', 'bindings', 'contract', 'evidence', 'id', 'kit', 'platforms', 'provider', 'restrictions', 'status', 'version']);
  });
});
