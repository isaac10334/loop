import { createManager } from './manager';
import { mountManager } from './surface';

const manager = createManager(sessionStorage, summary => window.confirm(summary));
const panel = document.querySelector<HTMLElement>('textarea, ol')!;
const expand = document.querySelector<HTMLButtonElement>('#expand')!;
function updateHost() {
  expand.disabled = manager.step() === 0;
}
expand.onclick = () => {
  panel.style.height = Math.min(400, panel.offsetHeight + manager.step()) + 'px';
};
updateHost();
const dispose = mountManager(document.querySelector('#manager')!, manager.inspect(), (action, revision) => {
  const next = manager.run({ action, revision });
  updateHost();
  return next;
});
window.addEventListener('pagehide', () => {
  expand.disabled = true;
  expand.onclick = null;
  dispose();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});
