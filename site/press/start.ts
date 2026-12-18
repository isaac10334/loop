import { startPress } from './app';

// Bookmarked before the gallery and labs got their own pages. The anchors
// themselves still point to the corresponding destinations with scripting off.
function followBookmark() {
  const route = new Map([
    ['#cloud-workbench','marketplace/'], ['#capability-studio','playground/?example=studio'],
    ['#playground','playground/?example=counter'], ['#landing-capabilities','docs/reference/support.html'],
    ['#source-title','#install'],
  ]).get(location.hash);
  if (location.hash === '#agent-setup') document.querySelector<HTMLDetailsElement>('#agent-setup')!.open = true;
  if (route) location.replace(new URL(route, new URL('./', location.href)));
  return !!route && !route.startsWith('#');
}
window.addEventListener('hashchange', followBookmark);
if (!followBookmark()) for (const root of document.querySelectorAll<HTMLElement>('[data-press]')) {
  const stop = startPress(root);
  window.addEventListener('pagehide', event => { if (!event.persisted) stop(); });
}
