import { mountTimeline } from './timeline.js';
const root = document.querySelector<HTMLElement>('#app')!;
const lifetime = new AbortController();
window.addEventListener('pagehide', () => lifetime.abort(), { once: true });
async function boot() {
  const response = await fetch('/kernel.wgsl', { signal: lifetime.signal });
  if (!response.ok) throw Error('Fixed kernel unavailable');
  const stop = await mountTimeline(root, await response.text());
  if (lifetime.signal.aborted) stop();
  else lifetime.signal.addEventListener('abort', stop, { once: true });
}
void boot().catch((error) => {
  if (!lifetime.signal.aborted) root.querySelector('#status')!.textContent = String(error);
});
