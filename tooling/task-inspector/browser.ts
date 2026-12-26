/** Browser adapter. Only pins, translation and call data cross into dedicated guest workers. */
import { bindPlan } from './plan';
import type { ResolvedHostPlan } from '@loop-kit/host';
import { createPureComponentSession } from '@loop-kit/component-polyengine';
import { inspect, type Contribution, type Task } from './inspector';
import type { Prepared } from './kit';

const panelWorld = 'sha256:c70c9e2da4af23c952ec077b60192b91fa649faa347744e8916bf5998549604e';
function browser(panel: Prepared): Contribution {
  const {name, artifact, bytes, plan, adapters, children} = panel;
  return {name, children, sha256: artifact.sha256, async open(scope) {
    if (children) {
      const worker = new Worker('./parent-worker.js', {type:'module'});
      scope.signal.addEventListener('abort', () => worker.terminate(), {once:true});
      return ([tasks]) => new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('E_PANEL_DEADLINE')),3000);
        const cancel = () => reject(scope.signal.reason);
        scope.signal.addEventListener('abort', cancel, {once:true});
        worker.onmessage = ({data}) => {
          clearTimeout(timer);
          scope.signal.removeEventListener('abort', cancel);
          if (data.error) reject(Error(data.error)); else resolve(data.title);
        };
        worker.onerror = e => { e.preventDefault(); clearTimeout(timer); reject(Error(e.message)); };
        worker.postMessage({panel, tasks});
      });
    }
    if (artifact.worldDigest !== panelWorld) throw Error('E_PANEL_WORLD');
    const session = await createPureComponentSession({
      workerUrl: './worker.js', artifact, signal: scope.signal, callTimeoutMs: 3000, maxPayloadBytes: 512,
      componentBytes: Uint8Array.from(atob(bytes), c => c.charCodeAt(0)), exports: ['diagnose'],
      translation: {plan, adapters: new Map(adapters.map(([name, values]) => [name, Uint8Array.from(values)]))},
    });
    scope.defer(() => session.dispose());
    return counts => session.call('diagnose', counts);
  }};
}
const {tasks, panels, plan}: {tasks: Task[]; panels: Prepared[]; plan: ResolvedHostPlan} = await (await fetch('./kit.json')).json();
const inspector = await inspect(tasks, bindPlan(plan, panels.map(browser), 'browser'), pending => {
  document.querySelector('#meta')!.setAttribute('data-pending', pending);
});
const text = (selector: string, value: string) => { document.querySelector(selector)!.textContent = value; };
const controls = document.querySelector('#controls')!;
const catalog = document.querySelector('#catalog')!;
for (const task of tasks) {
  const row = document.createElement('li');
  row.textContent = `${task.id} · ${task.provider} · ${task.requested.join(', ')}${task.unavailable ? ' · ' + task.unavailable : ''}`;
  catalog.append(row);
}
function render(line: string) {
  const snapshot = inspector.snapshot();
  text('#line', line);
  const detail = snapshot.children.map(c => `${c.owner}/${c.name}`).join(' → ');
  text('#meta', `diagnostics · ${snapshot.active} · generation ${snapshot.generation} ${detail}`);
  text('#events', [plan.planId, ...snapshot.events].join('\n'));
  text('#error', '');
  controls.replaceChildren();
  function button(label: string, action: () => Promise<string>) {
    const b = document.createElement('button');
    b.textContent = label;
    b.onclick = () => { void action().then(render, e => {
      if (snapshot.generation !== inspector.snapshot().generation && !String(e).includes('E_PANEL_STALE')) return;
      text('#error', String(e));
      text('#events', inspector.snapshot().events.join('\n'));
    }); };
    controls.append(b);
  }
  for (const {name} of snapshot.installed) button(name, () => inspector.select(name, snapshot.generation));
  if (snapshot.previous) button('Rollback', () => inspector.rollback(snapshot.generation));
  button('Refresh', inspector.handle());
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel staging';
  cancel.onclick = () => {
    void inspector.cancel()?.catch(error => text('#error', `Cancellation failed: ${String(error)}`));
  };
  controls.append(cancel);
}
window.addEventListener('pagehide', () => { void inspector.dispose().catch(console.error); }, {once:true});
render(await inspector.handle()());
