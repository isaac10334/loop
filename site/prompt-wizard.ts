/** The static page and the interactive wizard share one set of starter instructions. */
import { distribution } from './distribution';

export type AgentHarness = 'dsh' | 'codex' | 'claude' | 'generic';
export type LoopTarget = 'browser' | 'native' | 'headless';

export interface PromptWizardOptions {
  harness: AgentHarness;
  target: LoopTarget;
  goal: string;
}

const HARNESS_INFO: Record<AgentHarness, { label: string; guidance: string }> = {
  dsh: { label: 'DeepSeek Harness', guidance: 'Use the loop-host-kits skill if the session lists it.' },
  codex: { label: 'OpenAI Codex', guidance: 'Read AGENTS.md and any project instructions that apply. Use loop-host-kits if available.' },
  claude: { label: 'Claude Code', guidance: 'Read any applicable CLAUDE.md before editing.' },
  generic: { label: 'Any coding agent', guidance: 'Check the project instructions before editing.' }
};

const TARGET_INFO = {
  browser: {
    label: 'Browser (TypeScript)', create: '--kit browser', target: 'web',
    prereqs: 'Bun 1.3.14 and a browser.',
    check: 'Open the printed loopback URL. Activate Next by keyboard and check the greeting changes. Keep the tab open during shutdown.'
  },
  native: {
    label: 'Desktop (Rust / WebView2)', create: '--template desktop --language rust',
    prereqs: 'Rust 1.98.0 with wasm32-wasip2, MSVC C++ Build Tools, the Windows SDK and WebView2. Start with LOOP_HOST_SOURCE unset.'
  },
  headless: {
    label: 'Headless service (TypeScript)', create: '--kit headless', target: 'service',
    prereqs: 'Bun 1.3.14.',
    check: 'Look for “Headless application ready” and a message every five seconds. Verify the messages stop on shutdown.'
  }
} as const;

export function toProjectSlug(goal: string): string {
  const cleaned = goal
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
    .replace(/-+$/g, '');
  if (!cleaned) return 'my-loop-app';
  // The Rust starter requires a leading letter and rejects Windows device names.
  return /^(?:\d|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)/.test(cleaned) ? `app-${cleaned}` : cleaned;
}

export function buildAgentPrompt(options: PromptWizardOptions, site = 'https://isaac10334.github.io/loop/'): string {
  const harness = HARNESS_INFO[options.harness] ?? HARNESS_INFO.dsh;
  const target = TARGET_INFO[options.target] ?? TARGET_INFO.browser;
  const trimmedGoal = options.goal.trim() || 'a small interactive application with typed provider state';
  const slug = toProjectSlug(trimmedGoal);

  const steps = 'target' in target ? [
    'Review package.json, loop.config.ts and src/app.ts. Keep the generated npm pins.',
    'With permission, run `bun install --ignore-scripts`. Review bun.lock, then run `bun install --frozen-lockfile --ignore-scripts`.',
    'Config and application code run with my user permissions. Ask before granting trust for this run:',
    `  loop run . --config loop.config.ts --target ${target.target} --instance local --trust-local-config`,
    target.check,
    `In another terminal in ${slug}, run \`loop stop local --root . --target ${target.target}\`. Check the first process exits.`
  ] : [
    'Review loop.toml and component/. This starter uses the Rust application world. The native TypeScript kit requires a private package.',
    'Ask before building: Cargo can download dependencies and execute build scripts as my user.',
    'Run `loop run . --headless --actions increment,write-note`. Check count reaches 1 and the read-only note rejects the write.',
    'With permission, open the WebView2 window with `loop run .`. Close it and verify the process exits.'
  ];
  return [
    `Build ${trimmedGoal} using Loop Kit (${target.label} target, via ${harness.label}).`,
    harness.guidance,
    '',
    `Check \`loop --version\` for the Windows x64 release (loop ${distribution.windows.version}). ${target.prereqs}`,
    `If anything is missing, stop and ask. See ${site}docs/installation.html`,
    `Check ${site}llms.txt and ${site}docs/reference/support.html for the limits of this host.`,
    '',
    'Start outside an existing workspace. Use a fresh directory and inspect it before running code:',
    `  loop create ${slug} ${target.create} --yes`,
    `  loop inspect ${slug} --json`,
    `  cd ${slug}`,
    ...steps,
    '',
    'Once the starter works, implement the smallest useful version of my goal. Keep secrets and permission checks in the host. Grant guests only the imports they need.',
    'Track resources in their owning scope. Test cleanup and a fresh restart. Report what ran and what you could not verify.'
  ].join('\n');
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

export function renderPromptWizard(site = 'https://isaac10334.github.io/loop/'): string {
  const defaultGoal = 'an interactive tool with swappable provider state';
  const defaultPrompt = buildAgentPrompt({ harness: 'dsh', target: 'browser', goal: defaultGoal }, site);
  return `<section id="agent-setup" class="wizard-section" aria-labelledby="wizard-title" data-prompt-wizard data-site="${escapeHtml(site)}">
    <div class="section-heading">
      <h2 id="wizard-title">Set up your<br><span>coding agent.</span></h2>
      <p>Choose a starter for the Windows x64 CLI. Copy the prompt into your coding agent and review each step before granting access.</p>
    </div>
    <div class="wizard-shell">
      <div class="wizard-controls">
        <div class="wizard-field">
          <span class="wizard-label" id="wizard-harness-label">Agent harness</span>
          <div class="wizard-pills" role="group" aria-labelledby="wizard-harness-label">
            <button type="button" data-wizard-harness="dsh" aria-pressed="true">DeepSeek Harness</button>
            <button type="button" data-wizard-harness="codex" aria-pressed="false">Codex</button>
            <button type="button" data-wizard-harness="claude" aria-pressed="false">Claude Code</button>
            <button type="button" data-wizard-harness="generic" aria-pressed="false">Other agent</button>
          </div>
        </div>
        <div class="wizard-field">
          <span class="wizard-label" id="wizard-target-label">Target host</span>
          <div class="wizard-pills" role="group" aria-labelledby="wizard-target-label">
            <button type="button" data-wizard-target="browser" aria-pressed="true">Browser (Bun / TS)</button>
            <button type="button" data-wizard-target="native" aria-pressed="false">Desktop (Rust / WebView2)</button>
            <button type="button" data-wizard-target="headless" aria-pressed="false">Headless (Bun / TS)</button>
          </div>
        </div>
        <div class="wizard-field">
          <label class="wizard-label" for="wizard-goal-input">What do you want to build?</label>
          <input id="wizard-goal-input" class="wizard-input" type="text" value="${escapeHtml(defaultGoal)}" placeholder="e.g. a 2D tilemap editor with undo history" autocomplete="off">
          <div class="wizard-presets" aria-label="Example ideas">
            <button type="button" data-wizard-preset="an interactive tool with swappable provider state">Interactive tool</button>
            <button type="button" data-wizard-preset="a 2D simulation with an application-owned clock">2D simulation</button>
            <button type="button" data-wizard-preset="a local background watcher service with scoped state">Headless service</button>
          </div>
        </div>
      </div>
      <div class="wizard-output">
        <div class="wizard-output-bar">
          <span>agent-setup-prompt.txt</span>
          <button type="button" class="wizard-copy" data-wizard-copy>Copy prompt</button>
        </div>
        <pre><code data-wizard-code>${escapeHtml(defaultPrompt)}</code></pre>
      </div>
    </div>
  </section>`;
}

export function mountPromptWizard(root: HTMLElement): void {
  const harnessButtons = [...root.querySelectorAll<HTMLButtonElement>('[data-wizard-harness]')];
  const targetButtons = [...root.querySelectorAll<HTMLButtonElement>('[data-wizard-target]')];
  const presetButtons = [...root.querySelectorAll<HTMLButtonElement>('[data-wizard-preset]')];
  const goalInput = root.querySelector<HTMLInputElement>('#wizard-goal-input');
  const codeEl = root.querySelector<HTMLElement>('[data-wizard-code]');
  const copyButton = root.querySelector<HTMLButtonElement>('[data-wizard-copy]');
  if (!goalInput || !codeEl || !copyButton) return;

  let harness: AgentHarness = 'dsh';
  let target: LoopTarget = 'browser';

  const update = () => {
    codeEl.textContent = buildAgentPrompt({ harness, target, goal: goalInput.value }, root.dataset.site);
  };

  for (const button of harnessButtons) {
    button.addEventListener('click', () => {
      harness = (button.dataset.wizardHarness as AgentHarness) ?? 'dsh';
      for (const item of harnessButtons) item.setAttribute('aria-pressed', String(item === button));
      update();
    });
  }

  for (const button of targetButtons) {
    button.addEventListener('click', () => {
      target = (button.dataset.wizardTarget as LoopTarget) ?? 'browser';
      for (const item of targetButtons) item.setAttribute('aria-pressed', String(item === button));
      update();
    });
  }

  for (const preset of presetButtons) {
    preset.addEventListener('click', () => {
      goalInput.value = preset.dataset.wizardPreset ?? '';
      update();
    });
  }

  goalInput.addEventListener('input', update);

  copyButton.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(codeEl.textContent ?? '');
      copyButton.textContent = 'Copied';
      setTimeout(() => { copyButton.textContent = 'Copy prompt'; }, 1600);
    } catch {
      copyButton.textContent = 'Select prompt';
    }
  });

  update();
}
