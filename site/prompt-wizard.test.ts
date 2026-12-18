import { describe, expect, test } from 'bun:test';
import { distribution } from './distribution';
import { buildAgentPrompt, renderPromptWizard, toProjectSlug } from './prompt-wizard';

describe('agent prompt wizard', () => {
  test('uses the public Rust desktop starter, not the private Bun native kit', () => {
    const prompt = buildAgentPrompt({ harness: 'dsh', target: 'native', goal: 'Wizard Tower tactics prototype' });
    expect(prompt).toContain('Desktop (Rust / WebView2) target, via DeepSeek Harness');
    expect(prompt).toContain('loop create wizard-tower-tactics-prototy --template desktop --language rust --yes');
    expect(prompt).toContain('loop inspect wizard-tower-tactics-prototy --json');
    expect(prompt).toContain('wasm32-wasip2');
    expect(prompt).toContain('loop.toml');
    expect(prompt).toContain('loop run . --headless --actions increment,write-note');
    expect(prompt).toContain('read-only note rejects the write');
    expect(prompt).not.toMatch(/--kit native|bun install|loop.config.ts|--trust-local-config/);
  });

  test('pairs Bun targets with their own stop commands after review and one-time trust', () => {
    for (const [target, id, outcome] of [
      ['headless', 'service', 'Headless application ready'], ['browser', 'web', 'Next']
    ] as const) {
      const prompt = buildAgentPrompt({ harness: 'codex', target, goal: 'Pixel editor' });
      expect(prompt).toContain('Bun 1.3.14');
      const steps = [
        `loop create pixel-editor --kit ${target} --yes`, 'loop inspect pixel-editor --json', 'cd pixel-editor',
        'Review package.json', 'bun install --ignore-scripts', 'Review bun.lock', 'bun install --frozen-lockfile --ignore-scripts',
        'Ask before granting trust', `loop run . --config loop.config.ts --target ${id} --instance local --trust-local-config`,
        outcome, `loop stop local --root . --target ${id}`
      ];
      let previous = -1;
      for (const step of steps) {
        const index = prompt.indexOf(step);
        expect(index).toBeGreaterThan(previous);
        previous = index;
      }
      expect(prompt).not.toMatch(/--remember-here|--headless|--template desktop/);
    }
  });

  test('all harnesses use the published CLI without installing skills or changing settings', () => {
    for (const harness of ['dsh', 'codex', 'claude', 'generic'] as const) {
      const prompt = buildAgentPrompt({ harness, target: 'browser', goal: 'Demo' });
      expect(prompt).toContain(`Windows x64 release (loop ${distribution.windows.version})`);
      expect(prompt).toContain('docs/installation.html');
      expect(prompt).toContain('docs/reference/support.html');
      expect(prompt).not.toMatch(/loop-dev|git clone|loop skills (install|inspect)|--write/);
    }
  });

  test('generates valid CLI names for blank, numeric and Windows device names', () => {
    expect(toProjectSlug('  My Cool App!! v2  ')).toBe('my-cool-app-v2');
    expect(toProjectSlug('   ')).toBe('my-loop-app');
    expect(toProjectSlug('2D demo')).toBe('app-2d-demo');
    expect(toProjectSlug('CON')).toBe('app-con');
    expect(toProjectSlug('Lpt9')).toBe('app-lpt9');
    expect(toProjectSlug('Console')).toBe('console');
  });

  test('the static default gives the same runnable commands without JavaScript', () => {
    const html = renderPromptWizard();
    expect(html).toContain('data-prompt-wizard');
    expect(html).toContain('data-wizard-harness="dsh"');
    expect(html).toContain('data-wizard-target="native"');
    expect(html).toContain('--kit browser --yes');
    expect(html).toContain('loop stop local --root . --target web');
    expect(html).toContain('llms.txt');
  });
});
