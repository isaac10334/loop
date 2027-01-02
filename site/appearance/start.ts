import { mountAppearance } from './panel';

const example = new URL(location.href).searchParams.get('example');
const root = [...document.querySelectorAll<HTMLElement>('[data-appearance]')].find(node => {
  const lab = node.closest<HTMLElement>('[data-lab]');
  return !lab || lab.dataset.lab === example;
});
if (root) {
  let dispose = mountAppearance(root);
  window.addEventListener('pagehide', () => dispose());
  window.addEventListener('pageshow', event => {
    if (event.persisted) dispose = mountAppearance(root);
  });
}
