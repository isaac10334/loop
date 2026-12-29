/** Test-owned DOM and instrumentation. Only the narrow host port goes to the consumer. */
import { createDomSurface } from '@loop-kit/host-browser';
import { h, type UiEvent } from '@loop-kit/ui';
import { subscribe } from './consumer';
import { browserHost } from './host';

const root = document.createElement('section');
const other = document.createElement('section');
const run = document.createElement('button');
run.textContent = 'Scoped run';
root.append(run);
document.body.append(root, other);

const surface = createDomSurface({ root: other });
void surface.render({ revision: 0,
  root: h('button', { key: 'run', label: 'Semantic run', text: 'Semantic run' }) });
const events: UiEvent[] = [];
async function record() {
  for (;;) {
    const next = await surface.nextEvent();
    if (!next) return;
    events.push(next);
  }
}
void record();

// Deliberately include a real, resolvable button outside this host's subtree.
const scope = new AbortController();
const host = browserHost(root, new Map([
  ['run', run], ['other', other.querySelector('button')!],
]), scope.signal);
const port = { subscribe: host.subscribe };
const refusals = [
  host.subscribe('other', 'click', 'default'),
  host.subscribe('run', 'click', 'capture'),
  // Simulate a JS caller bypassing the generated TypeScript signatures.
  ...[true, { capture: true }, null].map(options =>
    Reflect.apply(host.subscribe, host, ['run', 'click', options])),
  Reflect.apply(host.subscribe, host, ['run', 'click', 'default', true]),
  host.subscribe('run', 'keydown', 'default'),
];
function open() {
  const result = subscribe(port);
  if (typeof result === 'string') throw Error(result);
  return result;
}
let current = open();
Object.assign(window, { trial: {
  refusals, events,
  duplicate: () => subscribe(port),
  poll: () => current.poll(),
  pending: () => host.pending,
  moveOut: () => document.body.append(run),
  reopen() { root.append(run); current = open(); },
  revoke: () => scope.abort(),
  dispose() { current.dispose(); current.dispose(); },
  finish() { surface.dispose(); return surface.inspect(); },
} });
