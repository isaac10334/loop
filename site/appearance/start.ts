import { mountAppearance } from './panel';

const root = document.querySelector<HTMLElement>('[data-appearance]');
if (root && (!root.closest('[data-lab]') || new URL(location.href).searchParams.get('example') === 'gears')) {
  let dispose = mountAppearance(root);
  window.addEventListener('pagehide', () => dispose());
  window.addEventListener('pageshow', event => {
    if (event.persisted) dispose = mountAppearance(root);
  });
}
