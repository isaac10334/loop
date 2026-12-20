import type { Build, CloudPanel } from '../../../tooling/cloud-compiler/contract.js';
import { buildIdentity, ready, sha256 } from './timeline.js';
import { makeHandoff, matches, maxHandoffBytes, parseHandoff, type Policy } from './handoff.js';

export type Domain = 'surface' | 'flow';
type Candidate = Policy;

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
  changed: () => void = () => {},
) {
  const doc = root.ownerDocument,
    box = doc.createElement('details');
  box.className = 'policy-review';
  box.innerHTML = `<summary>Review a finite policy</summary>
    <p>Run the selected build in its own worker. Compare every valid input with the two reviewed rules. Export data only, never permission to apply it.</p>
    <label>Contract <select><option value="surface">Surface · three modes</option><option value="flow">Flow · 33 head differences</option></select></label>
    <button type="button" data-probe>Check table</button> <button type="button" data-export disabled>Save table</button>
    <p role="status"></p>
    <div class="private-file">
      <strong>Keep the source for later</strong>
      <p>Save a private copy before closing this tab. It includes the entire WAT source, build identifiers, compiler pins and checked table. Give the match owner the table only.</p>
      <button type="button" data-pack disabled>Save private copy</button>
      <label>Recover source for the selected build<input type="file" data-file accept=".json,application/json" disabled></label>
      <div data-import-status role="status"></div>
      <button type="button" data-use disabled>Replace editor text</button>
    </div>`;
  root.append(box);
  const pick = box.querySelector('select')!,
    check = box.querySelector<HTMLButtonElement>('[data-probe]')!,
    save = box.querySelector<HTMLButtonElement>('[data-export]')!,
    pack = box.querySelector<HTMLButtonElement>('[data-pack]')!,
    file = box.querySelector<HTMLInputElement>('[data-file]')!,
    use = box.querySelector<HTMLButtonElement>('[data-use]')!,
    recovery = box.querySelector('[data-import-status]')!,
    status = box.querySelector('p[role]')!;
  let staged: { record: Awaited<ReturnType<typeof parseHandoff>>; previous: string } | undefined;
  let generation = 0,
    closed = false;
  let controller: AbortController | undefined,
    result: Candidate | undefined,
    current = '',
    source: string | undefined;
  const identity = (job?: Build) => (job && ready(job) ? buildIdentity(job) : '');
  function clear() {
    generation++;
    staged = undefined;
    use.disabled = pack.disabled = true;
    file.disabled = !current;
    file.value = '';
    recovery.textContent = '';
    const previous = controller;
    controller = undefined;
    previous?.abort();
    result = undefined;
    source = undefined;
    status.textContent = '';
    save.disabled = true;
    check.disabled = !current;
    if (previous && !closed) changed();
  }
  function update() {
    if (closed) return;
    const next = identity(selected());
    if (next !== current || (source !== undefined && editor.value !== source)) {
      current = next;
      clear();
    }
  }
  check.disabled = true;
  file.onchange = async () => {
    if (closed) return;
    const input = file.files?.[0];
    update();
    clear();
    if (!input || !current) return;
    const token = generation,
      previous = editor.value;
    try {
      if (input.size > maxHandoffBytes) throw Error();
      const data = new TextDecoder('utf-8', { fatal: true }).decode(await input.arrayBuffer());
      const record = await parseHandoff(data);
      update();
      if (token !== generation || previous !== editor.value) return;
      if (!matches(record, selected())) throw Error();
      staged = { record, previous };
      use.disabled = false;
      recovery.textContent = `Ready to restore ${record.table.type} source for ${record.operation.slice(0, 12)}. Replacing discards the current editor text. Recheck the table before exporting.`;
    } catch {
      if (token === generation)
        recovery.textContent = 'This copy does not match the selected build or is invalid. Editor unchanged.';
    }
  };
  use.onclick = () => {
    update();
    if (!staged || editor.value !== staged.previous || !matches(staged.record, selected())) return clear();
    const { record } = staged;
    pick.value = record.table.type;
    editor.value = record.source;
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    editor.focus();
  };
  editor.addEventListener('input', clear);
  pick.onchange = clear;
  check.onclick = async () => {
    if (closed) return;
    const job = selected();
    if (!job?.digest || !ready(job) || controller) return;
    update();
    clear();
    const c = (controller = new AbortController());
    check.disabled = true;
    status.textContent = 'Checking response table…';
    source = editor.value;
    changed();
    try {
      if ((await sha256(source)) !== job.source_sha256)
        throw Error('Restore the exact submitted source before checking this build.');
      c.signal.throwIfAborted();
      const guest = await port.open(job.id, job.digest, c.signal);
      // A port may finish opening after abort or fail to notice an interrupted
      // invoke. Release the returned session once, including on late failure.
      let disposal: Promise<void> | undefined;
      const release = () => (disposal ??= Promise.resolve().then(() => guest.dispose()));
      const interrupt = () => {
        void release().catch(() => {});
      };
      c.signal.addEventListener('abort', interrupt, { once: true });
      let candidate: Candidate;
      try {
        candidate = await evaluate(
          pick.value as Domain,
          job.digest,
          (input) => guest.invoke(input),
          c.signal,
        );
      } finally {
        c.signal.removeEventListener('abort', interrupt);
        await release();
      }
      update();
      if (c.signal.aborted || pick.value !== candidate.type) return;
      result = candidate;
      save.disabled = pack.disabled = false;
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
        changed();
      }
    }
  };
  save.onclick = () => download(false);
  pack.onclick = () => download(true);
  function download(privateCopy: boolean) {
    update();
    const job = selected();
    if (
      !result ||
      !job ||
      source === undefined ||
      result.component !== job.digest ||
      result.type !== pick.value
    )
      return;
    const data = privateCopy ? makeHandoff(job, source, result) : result;
    const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
    const link = doc.createElement('a');
    link.href = url;
    link.download = `${privateCopy ? 'private-source-' : ''}${result.type}-${result.component.slice(0, 12)}.json`;
    try {
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }
  return {
    update,
    clear,
    get busy() {
      return !!controller;
    },
    dispose() {
      if (closed) return;
      closed = true;
      current = '';
      clear();
      check.onclick = use.onclick = pack.onclick = save.onclick = null;
      pick.onchange = file.onchange = null;
      editor.removeEventListener('input', clear);
      box.remove();
    },
  };
}
