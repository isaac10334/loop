import { mountEditor } from './workbench/editor';
import { mountLab } from './labs/app';
import { startPress } from './press/app';
import { mountMechanism } from './mechanism';

const requested = new URLSearchParams(location.search).get('example');
const sections = [...document.querySelectorAll<HTMLElement>('.lab > [data-lab]')];
const selected = sections.find(section => section.dataset.lab === requested) ?? sections[0]!;
const name = selected.dataset.lab;
for (const section of sections) section.hidden = section !== selected;
for (const link of document.querySelectorAll<HTMLAnchorElement>('[data-example]')) {
  if (link.dataset.example === name) link.setAttribute('aria-current','page');
}
const dispose = name === 'code' ? mountEditor(selected.querySelector<HTMLElement>('.calculator')!)
  : name === 'relay' || name === 'transform' ? mountLab(selected,name)
  : name === 'press' ? startPress(selected.querySelector('[data-press]')!) : undefined;
if (name === 'gears') mountMechanism(selected.querySelector<HTMLElement>('.mechanism')!);
if (name === 'studio' || name === 'author') {
  const script = document.createElement('script');
  script.type = 'module';
  script.src = name === 'studio' ? '../assets/studio.js' : '../assets/workbench.js';
  selected.append(script);
}
if (dispose) window.addEventListener('pagehide', event => { if (!event.persisted) dispose(); });
