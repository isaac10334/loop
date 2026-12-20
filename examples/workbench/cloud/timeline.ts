import type { Build, CloudPanel } from '../../../tooling/cloud-compiler/contract.js';

type Guest = Awaited<ReturnType<CloudPanel['open']>>;
export const active = (b: Build) => ['queued', 'running', 'uploaded'].includes(b.status);
export const ready = (b?: Build) => b?.status === 'succeeded' && !('profile' in b.pins) && /^[a-f0-9]{64}$/.test(b.digest ?? '');
// A successful result cannot acquire new compiler pins on a refresh. Compare
// values, not the order in which the service serialized its object keys.
export function buildIdentity(job: Build) {
  const pins=job.pins;
  const tools='profile' in pins ? [pins.profile,pins.recipes.map(r=>[r.language,r.gain,r.sourceSha256,r.sha256])] : [pins.wasmtime,pins.parser,pins.driver];
  return JSON.stringify([job.id,job.project,job.source_sha256,job.digest,job.generation,tools]);
}
export async function sha256(source: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Only read() advances the cursor. List, submit and cancel responses are not replay pages. */
export class Timeline {
  jobs: Build[] = [];
  id = '';
  current?: Build;
  unknown = 'Reading builds…';
  pending?: Readonly<{key: string; source: string}>;
  sending = false;
  accepted = '';
  cancelling = false;
  opening = false;
  output = '';
  issue = '';
  cleanup = '';
  private live?: Guest;
  private candidate?: Guest;
  private loading?: AbortController;
  private selection = 0;
  private request = 0;
  private activation = 0;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private port: CloudPanel, private changed: () => void) {}

  select(id: string) {
    if (this.closed) return;
    this.selection++;
    this.invalidate();
    this.cancelling = false;
    this.issue = '';
    this.id = id;
    this.current = undefined;
    this.unknown = 'Reading build…';
    this.changed();
    return this.refresh(false);
  }

  async refresh(list = true) {
    if (this.closed) return;
    clearTimeout(this.timer);
    const token = ++this.request;
    try {
      if (list || !this.id) {
        const rows = await this.port.list();
        if (token !== this.request) return;
        this.id ||= rows[0]?.id ?? '';
        this.jobs = rows;
      }
      if (this.id) {
        const after = this.current?.sequence ?? 0;
        const page = await this.port.read(this.id, after);
        if (token !== this.request) return;
        if (page.id !== this.id || page.sequence < 1 || page.sequence !== after + page.events.length ||
            page.events.some((event, i) => event.seq !== after + i + 1) ||
            (this.current && !active(this.current) && (page.status !== this.current.status || buildIdentity(page)!==buildIdentity(this.current)))) {
          this.unknown = `Event gap · status unknown. Retrying after #${after}.`;
        } else {
          this.current = {...page, events: [...(this.current?.events ?? []), ...page.events]};
          const summary = {...page, events: []};
          this.jobs = this.jobs.some(row => row.id === this.id)
            ? this.jobs.map(row => row.id === this.id ? summary : row) : [...this.jobs, summary];
          this.unknown = '';
        }
      } else this.unknown = '';
    } catch {
      if (token !== this.request) return;
      this.unknown = 'Disconnected · status unknown. Reconnecting…';
    }
    const others = this.jobs.some(row => row.id !== this.id && active(row));
    if (this.unknown || others || (this.current && active(this.current))) {
      this.timer = setTimeout(() => void this.refresh(others || !this.id), 600);
    }
    this.changed();
  }

  forget() {
    if (this.closed || this.sending) return;
    this.pending = undefined;
    this.changed();
  }

  async submit(source: string) {
    if (this.closed || this.sending) return;
    const snapshot = this.pending ??= Object.freeze({key: crypto.randomUUID(), source});
    const selection = this.selection;
    this.sending = true;
    this.accepted = '';
    this.changed();
    try {
      const hash = await sha256(snapshot.source);
      if (this.closed) return;
      const job = await this.port.submit(snapshot.key, snapshot.source);
      if (this.closed || job.source_sha256 !== hash) return;
      this.pending = undefined;
      this.accepted = `Submitted source ${hash.slice(0, 12)} · build ${job.id}`;
      this.jobs = [job, ...this.jobs.filter(row => row.id !== job.id)];
      if (selection === this.selection) void this.select(job.id);
      else void this.refresh();
    } catch { /* Delivery uncertain: only an explicit retry may resend this exact pair. */ }
    finally { this.sending = false; if (!this.closed) this.changed(); }
  }

  async cancel() {
    if (this.closed || this.unknown || this.cancelling || !this.current || !active(this.current)) return;
    const selection = this.selection;
    this.cancelling = true;
    this.issue = '';
    this.changed();
    try { await this.port.cancel(this.id); }
    catch { if (selection === this.selection) this.issue = 'Cancellation not confirmed. Check build status.'; }
    if (selection !== this.selection) return;
    this.cancelling = false;
    this.changed();
    await this.refresh(false);
  }

  private async release(guest?: Guest) {
    try { await guest?.dispose(); }
    catch { this.cleanup = 'Could not confirm component disposal.'; if (!this.closed) this.changed(); }
  }
  private invalidate() {
    this.activation++;
    this.loading?.abort();
    this.loading = undefined;
    this.opening = false;
    void this.release(this.candidate);
    this.candidate = undefined;
  }
  async open() {
    const build = this.current;
    if (this.closed || this.opening || this.unknown || !build?.digest || !ready(build)) return;
    const token = ++this.activation;
    this.opening = true;
    this.issue = '';
    this.changed();
    try {
      this.loading=new AbortController();
      const guest = await this.port.open(build.id, build.digest, this.loading.signal);
      if (token !== this.activation) return this.release(guest);
      this.candidate = guest;
      const bytes = await guest.invoke(new Uint8Array([65, 66]));
      if (token !== this.activation) return;
      const preview = bytes.subarray(0, 256);
      const more = bytes.length > preview.length ? ` … (${bytes.length} bytes total)` : '';
      const text = new TextDecoder().decode(preview);
      this.output = `${build.id} · AB → [${preview.join(', ')}] ${JSON.stringify(text)}${more}`;
      void this.release(this.live);
      this.live = guest;
      this.candidate = undefined;
      this.loading = undefined; // live session is released on revoke/replacement
    } catch {
      if (token !== this.activation) return;
      this.issue = 'Could not open or invoke this component.';
    }
    this.invalidate();
    this.changed();
  }
  revoke() {
    this.invalidate();
    void this.release(this.live);
    this.live = undefined;
    this.output = '';
    if (!this.closed) this.changed();
  }
  dispose() {
    this.closed = true;
    this.pending = undefined;
    this.selection++;
    this.request++;
    clearTimeout(this.timer);
    this.revoke();
  }
}
