import { key, reset, type Store } from './recovery';

const choices = {
  missing: ['acquire'],
  installed: ['configure', 'configureCompact'],
  configured: ['bind'],
  bound: ['authorize'],
  authorized: ['activate', 'revoke'],
  active: ['revoke'],
  revoked: ['restore'],
  broken: [],
} as const;
type Phase = keyof typeof choices;
export type Action = 'inspect' | (typeof choices)[Phase][number];
export type Request = { action: Action; revision: number };
export interface View {
  revision: number;
  generation: number;
  active: string;
  binding: string | null;
  pixels: 10 | 20 | null;
  phase: Phase;
  details: string[];
  audit: string[];
  actions: Action[];
  message: string;
}

// This host understands one closed, data-only layout recipe. No executable import.
const recipe = '{"provider":"layout@1","steps":[10,20]}';
const pin = 'layout@1';
type Snapshot = { revision: number; generation: number; phase: Phase; pixels?: 10 | 20; installed?: string; binding?: string; audit: string[] };
function read(raw: string | null): Snapshot {
  if (raw === null || raw === reset) {
    return { revision: 0, generation: 0, phase: 'missing', audit: raw ? ['Offline reset'] : [] };
  }
  const saved = JSON.parse(raw);
  const configured = !['missing', 'installed'].includes(saved.phase);
  const bound = configured && saved.phase !== 'configured';
  if (!Number.isSafeInteger(saved.revision) || saved.revision < 0 ||
      saved.revision >= Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(saved.generation) ||
      saved.generation < 0 || saved.generation > saved.revision ||
      typeof saved.phase !== 'string' || !Object.hasOwn(choices, saved.phase) ||
      saved.phase === 'broken' ||
      saved.installed !== (saved.phase === 'missing' ? undefined : recipe) ||
      saved.binding !== (bound ? pin : undefined) ||
      (configured ? saved.pixels !== 10 && saved.pixels !== 20 : saved.pixels !== undefined) ||
      !Array.isArray(saved.audit) || saved.audit.length > 12 ||
      !saved.audit.every((line: unknown) => typeof line === 'string' && line.length <= 160)) {
    throw Error('Invalid layout record');
  }
  // The log is informational. Never hydrate authority from a saved phase.
  if (saved.phase === 'active' || saved.phase === 'authorized') saved.phase = 'bound';
  return saved;
}

function valid(value: unknown): value is Request {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = Object.keys(value);
  return fields.length === 2 && fields.includes('revision') && fields.includes('action') &&
    Number.isSafeInteger((value as Request).revision) && typeof (value as Request).action === 'string';
}

/** One synchronous host session. Only the trusted owner supplies consent and storage. */
export function createManager(store: Store, confirm: (summary: string) => boolean,
  bundled: string = recipe) {
  let raw: string | null = null;
  let state: Snapshot;
  const broken: Snapshot = { revision: 0, generation: 0, phase: 'broken', audit: [] };
  try {
    raw = store.getItem(key);
    state = read(raw);
  } catch { state = broken; }

  function current() {
    try { if (store.getItem(key) !== raw) state = broken; }
    catch { state = broken; }
    return state;
  }

  function inspect(message = ''): View {
    const { revision, generation, phase, pixels, audit } = current();
    const bound = state.binding === pin;
    return {
      revision, generation, phase, audit: [...audit], actions: [...choices[phase]],
      binding: bound ? pin : null, pixels: pixels ?? null,
      active: phase === 'active' ? pin : 'none',
      message: phase === 'broken' ? 'Layout record unavailable or changed. Reload or use offline recovery.' : message,
      details: [
        'Capability · Expand the panel by ' + (pixels ?? '10 or 20') + ' px',
        'Lock · ' + (bound ? pin : 'unbound → ' + pin),
        'Source · Local bundle, ' + (bundled !== recipe ? 'invalid pin' :
          phase === 'missing' ? 'available offline' : phase === 'broken' ? 'unknown' : 'installed locally'),
        'Dependencies · Built-in layout engine v1',
        'Account · None · Device · This host only',
        'Permission · Supply the expansion step for this session · ' +
          (phase === 'authorized' || phase === 'active' ? 'granted' : 'not granted'),
        'Cost · Free · Source transfer · 0 bytes',
        'Migration · Stateless, no data to copy',
        'Live · Local step change. Restart · Startup adapter unavailable. Rebuild · Native adapter not linked.',
        'Connected providers · None paired',
      ],
    };
  }

  let busy = false;
  function run(input: unknown): View {
    if (busy || !valid(input)) return inspect('Invalid or busy request');
    const { action, revision } = input;
    if (action === 'inspect') return inspect();
    if (revision !== current().revision) return inspect('Stale revision');
    if (!inspect().actions.includes(action)) return inspect('Action unavailable');
    busy = true;
    try {
      let { phase, generation, pixels, installed, binding } = state;
      let message = '';
      if (bundled !== recipe && action !== 'revoke') {
        message = 'Broken provider. Restore the pinned local bundle and retry.';
      } else {
        switch (action) {
          case 'acquire': installed = bundled; phase = 'installed'; break;
          case 'configure':
          case 'configureCompact':
            pixels = action === 'configure' ? 20 : 10;
            phase = 'configured';
            break;
          case 'bind': binding = pin; phase = 'bound'; break;
          case 'activate': phase = 'active'; break;
          case 'revoke': phase = 'revoked'; break;
          case 'authorize':
          case 'restore': {
            const prompt = action === 'restore' ? 'Restore and activate' : 'Allow';
            if (confirm(prompt + ' ' + pin + ' for this session?\n' + inspect().details.join('\n')) === true) {
              phase = action === 'restore' ? 'active' : 'authorized';
            } else message = 'Permission denied';
            break;
          }
        }
      }
      if (current() === broken) return inspect();
      if (phase !== state.phase && (phase === 'active' || state.phase === 'active')) generation++;
      const line = '#' + (revision + 1) + ' · ' + action + ' ' + pin + (pixels ? ' ' + pixels + 'px' : '') + ' · ' + (message || phase) + ' · g' + generation;
      const next = { revision: revision + 1, generation, phase, pixels, installed, binding, audit: [...state.audit.slice(-11), line] };
      const encoded = JSON.stringify(next);
      store.setItem(key, encoded);
      raw = encoded;
      state = next;
      return inspect(message);
    } catch {
      if (action === 'revoke') state = broken;
      return inspect('Host operation failed');
    } finally { busy = false; }
  }
  return { run, inspect: () => inspect(), step: () => current().phase === 'active' ? (state.pixels ?? 0) : 0 };
}
