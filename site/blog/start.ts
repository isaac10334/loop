import { mountFilm } from '../film/app';
import { startPress } from '../press/app';

for (const root of document.querySelectorAll<HTMLElement>('[data-press-figure],[data-film]')) {
  const stop = root.hasAttribute('data-film') ? mountFilm(root) : startPress(root);
  window.addEventListener('pagehide', event => { if (!event.persisted) stop(); });
}
