/** Local browser examples. The same reviewed step drives two different controls. */
import { mountReview, type Check, type Provider } from './review';
import type { UiEvent } from '@loop-kit/ui';

const root = document.querySelector<HTMLElement>('#review')!;
const main = document.querySelector('main')!;
const steps = { standard: () => 10, double: () => 20 };

function editorHost() {
  const source = document.createElement('textarea');
  source.value = 'export const step = 10;';
  source.setAttribute('aria-label', 'Source');
  const expand = document.createElement('button');
  expand.textContent = 'Expand editor';
  main.append(source, expand);
  return (value: Provider) => {
    expand.onclick = () => { source.style.height = Math.min(400, source.offsetHeight + steps[value]()) + 'px'; };
  };
}

function historyHost() {
  const runs = document.createElement('ol');
  for (const text of ['Checks passed', 'Source saved', 'Draft created']) {
    const item = document.createElement('li');
    item.textContent = text;
    runs.append(item);
  }
  const expand = document.createElement('button');
  expand.textContent = 'Expand history';
  main.append(runs, expand);
  let step = steps.standard;
  expand.onclick = () => { runs.style.height = Math.min(300, runs.offsetHeight + step()) + 'px'; };
  return (value: Provider) => { step = steps[value]; };
}

const editor = location.pathname === '/editor';
document.title = document.querySelector('h1')!.textContent = editor ? 'Source editor' : 'Run history';
const activate = editor ? editorHost() : historyHost();
let active: Provider = 'standard';
activate(active);

type Outcome = 'ok' | 'denied' | 'failed';
type Entry = UiEvent | { index: number; outcome: Outcome };
const trace: Entry[] = [];
const requests: { signal: AbortSignal; resolve(value: boolean): void; reject(error: Error): void }[] = [];
const trial = location.search === '?trial';
const check: Check = trial
  ? (_, signal) => new Promise((resolve, reject) => requests.push({ signal, resolve, reject }))
  : async (value, signal) => {
      await new Promise(resolve => setTimeout(resolve, 500));
      signal.throwIfAborted();
      return Object.hasOwn(steps, value);
    };
const frames: string[] = [];
const review = mountReview(root, check, value => { activate(value); active = value; }, event => {
  if (trial) trace.push(event);
}, () => {
  if (trial) frames.push(JSON.stringify([root.innerText, document.activeElement?.getAttribute('data-loop-key'), active]));
});
window.addEventListener('pagehide', event => { if (!event.persisted) review.dispose(); });

// Controlled completions deliberately ignore abort. No production port or remote input.
if (trial) {
  function finish(index: number, outcome: Outcome) {
    trace.push({ index, outcome });
    const request = requests[index];
    if (outcome === 'failed') request.reject(Error('Unavailable'));
    else request.resolve(outcome === 'ok');
  }
  Object.assign(window, { trial: {
    finish, dispose: review.dispose,
    snapshot: () => ({ trace, active, aborted: requests.map(r => r.signal.aborted), closed: review.inspect().closed, frames }),
    async replay(entries: Entry[]) {
      for (const entry of entries) {
        if ('index' in entry) finish(entry.index, entry.outcome);
        else {
          // An agent has no keyboard focus yet. Replay the user's entry into the surface.
          if (!trace.length) root.querySelector('button')!.focus();
          review.event(entry);
        }
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
    },
  } });
}
