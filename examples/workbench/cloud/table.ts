import type { Build, CloudPanel } from '../../../tooling/cloud-compiler/contract.js';
import { ready, sha256 } from './timeline.js';

export type Domain = 'surface' | 'flow';
type Candidate = { version: 1; type: Domain; rules: 1 | 2; component: string; table: number[] };

/** Exhaust a small, versioned domain instead of trusting a self-reported type.
 * Only the resulting declarative table crosses into another application. */
export async function evaluate(
  domain: Domain,
  component: string,
  call: (input: Uint8Array) => Promise<Uint8Array>,
  signal: AbortSignal,
): Promise<Candidate> {
  if (!/^[0-9a-f]{64}$/.test(component) || (domain !== 'flow' && domain !== 'surface'))
    throw Error('Invalid table contract');
  const count = domain === 'surface' ? 3 : 33,
    table: number[] = [];
  for (let i = 0; i < count; i++) {
    signal.throwIfAborted();
    const bytes = await call(Uint8Array.of(1, i));
    if (bytes.length !== 2 || bytes[0] !== 1) throw Error(`Invalid ${domain} response at ${i}`);
    table.push(bytes[1]!);
  }
  for (const bytes of [[], [1], [2, 0], [1, count], [1, 0, 0]]) {
    signal.throwIfAborted();
    if ((await call(Uint8Array.from(bytes))).length) throw Error('Malformed input accepted');
  }
  signal.throwIfAborted();
  for (const rules of [1, 2] as const) {
    if (table.every((v, i) => v === (domain === 'surface' ? (i + rules) % 3 : Number(i >= rules))))
      return { version: 1, type: domain, rules, component, table };
  }
  throw Error('Result does not match a reviewed policy');
}

export function reviewTable(
  root: HTMLElement,
  port: Pick<CloudPanel, 'open'>,
  selected: () => Build | undefined,
  editor: HTMLTextAreaElement,
) {
  const doc = root.ownerDocument,
    box = doc.createElement('details');
  box.className = 'policy-review';
  box.innerHTML = `<summary>Review a finite policy</summary>
    <p>Run the selected build in its own worker. Compare every valid input with the two reviewed rules. Export data only, never permission to apply it.</p>
    <label>Contract <select><option value="surface">Surface · three modes</option><option value="flow">Flow · 33 head differences</option></select></label>
    <button type="button" data-probe>Check table</button> <button type="button" data-export disabled>Save table</button>
    <p role="status"></p>`;
  root.append(box);
  const pick = box.querySelector('select')!,
    check = box.querySelector<HTMLButtonElement>('[data-probe]')!,
    save = box.querySelector<HTMLButtonElement>('[data-export]')!,
    status = box.querySelector('p[role]')!;
  let controller: AbortController | undefined,
    result: Candidate | undefined,
    current = '',
    source: string | undefined;
  const identity = (job?: Build) => (job && ready(job) ? `${job.id}:${job.digest}:${job.source_sha256}` : '');
  function clear() {
    controller?.abort();
    controller = undefined;
    result = undefined;
    source = undefined;
    status.textContent = '';
    save.disabled = true;
    check.disabled = !current;
  }
  function update() {
    const next = identity(selected());
    if (next !== current || (source !== undefined && editor.value !== source)) {
      current = next;
      clear();
    }
  }
  check.disabled = true;
  editor.addEventListener('input', clear);
  pick.onchange = clear;
  check.onclick = async () => {
    const job = selected();
    if (!job?.digest || !ready(job) || controller) return;
    update();
    clear();
    const c = (controller = new AbortController());
    check.disabled = true;
    status.textContent = 'Checking response table…';
    source = editor.value;
    try {
      if ((await sha256(source)) !== job.source_sha256)
        throw Error('Restore the exact submitted source before checking this build.');
      c.signal.throwIfAborted();
      const guest = await port.open(job.id, job.digest, c.signal);
      let candidate: Candidate;
      try {
        candidate = await evaluate(
          pick.value as Domain,
          job.digest,
          (input) => guest.invoke(input),
          c.signal,
        );
      } finally {
        await guest.dispose();
      }
      update();
      if (c.signal.aborted || pick.value !== candidate.type) return;
      result = candidate;
      save.disabled = false;
      status.textContent =
        candidate.type === 'flow'
          ? `Flow threshold: ${candidate.rules}. Checked all 33 inputs. Shared change; preview against the owner checkpoint.`
          : `Surface rotation: 0 → ${candidate.rules}. Natural, survey, clay → ${candidate.table.map((n) => ['natural', 'survey', 'clay'][n]).join(', ')}. Local view only.`;
    } catch (e) {
      if (!c.signal.aborted)
        status.textContent = e instanceof Error ? e.message : 'Could not verify this result';
    } finally {
      if (controller === c) {
        controller = undefined;
        check.disabled = !current;
      }
    }
  };
  save.onclick = () => {
    update();
    if (!result || result.component !== selected()?.digest || result.type !== pick.value) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(result)], { type: 'application/json' }));
    const link = doc.createElement('a');
    link.href = url;
    link.download = `${result.type}-${result.component.slice(0, 12)}.json`;
    try {
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  };
  return {
    update,
    clear,
    dispose() {
      clear();
      editor.removeEventListener('input', clear);
      box.remove();
    },
  };
}
