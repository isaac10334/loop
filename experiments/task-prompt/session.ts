import { createHost } from '@loop-kit/host';

export type Event = { type: 'delta' | 'tool' | 'usage' | 'error' | 'cancel'; text: string };
export type Ports = { plan(signal: AbortSignal, id?: string): Promise<unknown>; run(plan: unknown, signal: AbortSignal): Promise<unknown>; stream(prompt: string, signal: AbortSignal): AsyncIterable<Event> };
export type Entry = { id: string; parent?: string; kind: 'user' | 'assistant' | 'tool' | 'usage' | 'error' | 'proposal' | 'receipt'; text: string };
export type Thread = { id: string; parent?: string; title: string; draft: string; entries: Entry[]; status: 'idle' | 'planning' | 'approval' | 'running' | 'interrupted'; };
const MAX = 16000;
const id = () => crypto.randomUUID();
const bounded = (s: string) => s.length > MAX ? s.slice(0, MAX) + '\n[output truncated]' : s;
const printable = (v: unknown) => { try { return bounded(typeof v === 'string' ? v : JSON.stringify(v, null, 2) ?? String(v)); } catch { return '[unprintable result]'; } };
const redact = (s: string) => s.replace(/\b(Bearer\s+)[^\s]+/gi, '$1[redacted]').replace(/\b((?:api[_-]?key|token|password|secret)["']?\s*[:=]\s*["']?)[^\s,;"']+/gi, '$1[redacted]');

/** Owns one task per thread. Cancellation is cooperative; join waits for the port to settle. */
export class Sessions {
  threads: Thread[] = [];
  active = '';
  private host = createHost();
  private scope = this.host.scope({ name: 'task-prompt' });
  private tasks = new Map<string, { cancel: () => void; result: Promise<unknown> }>();
  private proposals = new Map<string, unknown>();
  constructor(private ports: Ports, private storage: Pick<Storage, 'getItem' | 'setItem'> | undefined, private changed: () => void = () => {}) {
    try {
      const data = JSON.parse(storage?.getItem('loop-task-prompt-v1') ?? 'null');
      if (data?.version === 1 && Array.isArray(data.threads)) {
        this.threads = data.threads.filter((t: Thread) => t && typeof t.id === 'string' && Array.isArray(t.entries)).slice(0, 30).map((t: Thread) => ({ ...t, draft: typeof t.draft === 'string' ? bounded(t.draft) : '', entries: t.entries.slice(-100), status: t.status === 'idle' ? 'idle' : 'interrupted' }));
        this.active = this.threads.some(t => t.id === data.active) ? data.active : this.threads[0]?.id;
      }
    } catch { /* unavailable or corrupt storage starts a new session */ }
    if (!this.threads.length) this.create();
  }
  save() {
    // Never persist port values, opaque plans, controllers or credential-like strings.
    try { this.storage?.setItem('loop-task-prompt-v1', JSON.stringify({ version: 1, active: this.active, threads: this.threads.map(t => ({ ...t, title: redact(t.title), draft: redact(t.draft), entries: t.entries.map(e => ({ ...e, text: redact(e.text) })) })) })); } catch { /* storage is optional */ }
    this.changed();
  }
  create(parent?: Thread, through?: string) {
    if (this.threads.length >= 30) return this.threads.find(t => t.id === this.active)!;
    const history = parent?.entries ?? [];
    const end = through === undefined ? history.length : history.findIndex(e => e.id === through) + 1;
    if (through !== undefined && !end) throw Error('Message no longer available');
    // Entries preserve causal IDs; pending effects and approvals never transfer.
    const entries = history.slice(0, end).map(e => ({...e}));
    const t: Thread = { id: id(), parent: parent?.id, title: parent ? `Branch · ${parent.title}`.slice(0,64) : 'New session', draft: '', entries, status: 'idle' };
    this.threads.unshift(t); this.active = t.id; this.save(); return t;
  }
  select(thread: Thread) { this.active = thread.id; this.save(); }
  move(thread: Thread, direction: -1 | 1) { const from = this.threads.indexOf(thread), to = from + direction; if (from < 0 || to < 0 || to >= this.threads.length) return; [this.threads[from], this.threads[to]] = [this.threads[to]!, this.threads[from]!]; this.save(); }
  draft(t: Thread, value: string) { t.draft = value.slice(0, MAX); this.save(); }
  private add(t: Thread, kind: Entry['kind'], text: string) { const e = { id: id(), parent: t.entries.at(-1)?.id, kind, text: bounded(text) }; t.entries.push(e); if (t.entries.length > 100) t.entries.shift(); this.save(); return e; }
  private start(t: Thread, action: (signal: AbortSignal) => Promise<void>) {
    if (this.tasks.has(t.id)) return;
    const task = this.scope.task(async ({ signal }) => { try { await action(signal); } catch (e) { if (!signal.aborted) this.add(t, 'error', e instanceof Error ? e.message : String(e)); } finally { if (t.status !== 'approval') t.status = signal.aborted ? 'interrupted' : 'idle'; this.save(); } });
    this.tasks.set(t.id, { cancel: () => { void task.cancel(); }, result: task.result });
    this.save();
    void task.result.catch(() => {}).finally(() => { this.tasks.delete(t.id); this.save(); });
  }
  submit(t: Thread, prompt: string) {
    prompt = prompt.trim(); if (!prompt || this.tasks.has(t.id) || t.status === 'approval') return;
    this.proposals.delete(t.id); t.draft = ''; if (t.title === 'New session') t.title = prompt.slice(0, 48); this.add(t, 'user', prompt);
    if (/^why did dev fail\??$/i.test(prompt)) {
      this.plan(t, 'inspect');
    } else { this.stream(t, prompt); }
  }
  plan(t: Thread, taskId: string) {
    if (this.tasks.has(t.id) || t.status === 'approval') return;
    this.proposals.delete(t.id);
    t.status = 'planning';
    this.start(t, async signal => { const p = await this.ports.plan(signal, taskId); if (signal.aborted) return; this.proposals.set(t.id, p); this.add(t, 'proposal', printable(p)); t.status = 'approval'; this.save(); });
  }
  private stream(t: Thread, prompt: string) {
    t.status = 'running'; this.start(t, async signal => {
      let response: Entry | undefined;
      for await (const event of this.ports.stream(prompt, signal)) {
        if (signal.aborted) break;
        if (event.type === 'delta') { if (!response) response = this.add(t, 'assistant', ''); response.text = bounded(response.text + event.text); this.save(); }
        else { response = undefined; this.add(t, event.type === 'cancel' ? 'error' : event.type, event.type === 'tool' ? `Inspect request (not executed):\n${event.text}` : event.text); }
      }
    });
  }
  approve(t: Thread) {
    if (t.status !== 'approval' || !this.proposals.has(t.id) || this.tasks.has(t.id)) return;
    const p = this.proposals.get(t.id); this.proposals.delete(t.id); t.status = 'running';
    this.start(t, async signal => { const result = await this.ports.run(p, signal); if (signal.aborted) return;
      this.add(t, 'receipt', printable(result));
      const reason = (result as {result?:{dev?:unknown}})?.result?.dev;
      if (typeof reason === 'string') this.add(t, 'assistant', `Workspace inspection · no configuration executed\n\n${reason}`); });
  }
  cancel(t: Thread) { if (t.status === 'approval') { this.proposals.delete(t.id); t.status = 'interrupted'; this.save(); } else this.tasks.get(t.id)?.cancel(); }
  join(t: Thread) { return this.tasks.get(t.id)?.result ?? Promise.resolve(); }
  async dispose() { await this.host.dispose(); }
}
