/** Trusted browser adapters: artwork, paper, URLs, optical controls and downloads. */
import { createDomSurface } from '@loop-kit/host-browser';
import { drawProof, type Screen } from './art';
import { bind, controls, type Action, type View } from './controls';
import { createJob, defaults, other, parseRecipe, recipeQuery, title, type Recipe, type Plate, type Impression } from './job';
import { tabDrawer } from './drawer';
import { machine } from './machine';

function expose({ screen, register }: Recipe, plate: Plate) {
  const canvas = document.createElement('canvas');
  canvas.width = 1200; canvas.height = 960;
  drawProof(canvas, screen, register, plate);
  return canvas;
}
function exportSheet(image: HTMLCanvasElement, recipe: Recipe, plate: Plate) {
  const a = document.createElement('a');
  a.download = `nocturne-${recipe.screen}-${plate}-${recipe.register}.png`;
  a.href = image.toDataURL('image/png');
  a.click();
}

/** Compare the identical 120 × 120 sample on adjacent sheets. No rescreening. */
function binocular() {
  const lenses: ((x: number, y: number, touch: boolean) => void)[] = [];
  return {
    add(draw: typeof lenses[number]) { lenses.push(draw); },
    aim(x: number, y: number, touch = false) { for (const draw of lenses) draw(x,y,touch); },
    close() { for (const draw of lenses) draw(-1,-1,false); },
  };
}
function paper(image: HTMLCanvasElement, label: string, signal: AbortSignal, pair: ReturnType<typeof binocular>) {
  const card = document.createElement('figure'), mount = document.createElement('div');
  const caption = document.createElement('figcaption'), lens = document.createElement('canvas');
  const ctx = lens.getContext('2d')!;
  card.className = 'press-card'; mount.className = 'loupe'; mount.tabIndex = 0;
  mount.setAttribute('role','group');
  mount.setAttribute('aria-label', `${label}. Use arrow keys or drag to magnify. Escape to dismiss.`);
  lens.className = 'magnifier'; lens.width = lens.height = 320;
  image.setAttribute('role','img'); image.setAttribute('aria-label','Nocturne moth proof');
  caption.textContent = label;
  mount.append(image,lens); card.append(mount,caption);
  let x = .27, y = .34;
  pair.add((u, v, touch) => {
    if (u < 0) { mount.classList.remove('examining'); return; }
    x = Math.max(.02,Math.min(.98,u)); y = Math.max(.02,Math.min(.98,v));
    lens.style.left = `${x*100}%`; lens.style.top = `${y*100}%`;
    lens.style.setProperty('--aim',lens.style.left);
    lens.classList.toggle('finger',touch);
    ctx.fillStyle = '#ece5cf'; ctx.fillRect(0,0,320,320);
    ctx.drawImage(image, x*image.width-60, y*image.height-60,120,120,0,0,320,320);
    mount.classList.add('examining');
  });
  const pointer = (event: PointerEvent) => {
    if (event.pointerType === 'touch' && !event.buttons) return;
    const box = image.getBoundingClientRect();
    pair.aim((event.clientX-box.left)/box.width,(event.clientY-box.top)/box.height,event.pointerType === 'touch');
  };
  const close = pair.close;
  mount.addEventListener('pointermove',pointer,{ signal });
  mount.addEventListener('pointerdown',pointer,{ signal });
  mount.addEventListener('pointerleave',close,{ signal });
  mount.addEventListener('focus',() => { if (mount.matches(':focus-visible')) pair.aim(x,y); },{ signal });
  mount.addEventListener('blur',close,{ signal });
  mount.addEventListener('keydown',e => {
    if (e.key === 'Escape') return close();
    if (!e.key.startsWith('Arrow')) return;
    e.preventDefault();
    pair.aim(x + (e.key === 'ArrowLeft' ? -.05 : e.key === 'ArrowRight' ? .05 : 0),
         y + (e.key === 'ArrowUp' ? -.05 : e.key === 'ArrowDown' ? .05 : 0));
  },{ signal });
  return card;
}

async function mountPress(root: HTMLElement, signal: AbortSignal) {
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const prefix = root.dataset.root!;
  const initial = parseRecipe(new URLSearchParams(location.search));
  const memory = tabDrawer(prefix);
  const saved = memory.load(initial);
  const preview = root.hasAttribute('data-preview');
  // The cover needs one canvas, not a replay of every print in this tab.
  // Hand off the prior recipes to Playground without granting any access.
  const prior = preview ? saved.sheets : [];
  const replay = preview ? [] : saved.sheets;
  // Finish the first live proof during the pass downloads, not after them.
  const job = await createJob(initial, expose);
  const [bench, first] = await Promise.all([machine(root, prefix, signal),
    replay.length ? undefined : job.expose(saved.plate),
  ]).catch(async error => { await job.dispose(); throw error; });
  if (signal.aborted) return job.dispose();
  const message = get('[data-message]');
  const detail = root.querySelector<HTMLElement>('[data-detail]');
  const dialog = root.querySelector<HTMLElement>('.press-inside');
  let open = false, busy = false, plate: Plate = saved.plate, current: Impression<HTMLCanvasElement>;
  let persistent = true;
  const pending: {action: Action|'register'; value?: number}[] = [];
  const parts = preview ? ['preview'] as const : ['bench','panel','inspector'] as const;
  const sets = parts.map(part => {
    const node = get(`[data-controls=${part}]`);
    const binding = bind(createDomSurface({ root: node, signal }), (action,value) => { void handle(action,value); });
    return { part, binding };
  });
  let cards = new AbortController();
  signal.addEventListener('abort', () => {
    cards.abort();
    for (const { binding } of sets) void binding.dispose();
    void job.dispose();
  }, { once:true });
  function render() {
    if (signal.aborted) return;
    const { recipe, proofs, ...state } = job.state;
    const view: View = { ...state, recipe, open, plate, count: proofs.length };
    for (const { part,binding } of sets) void binding.render(controls(view,part));
    if (preview) {
      const link = get<HTMLAnchorElement>('[data-try]');
      link.href = `playground/?example=press&${recipeQuery(recipe)}`;
      const count = Math.min(4, proofs.length + prior.length);
      link.textContent = persistent && count ? `View ${count} print${count === 1 ? '' : 's'} →` : 'Playground →';
      return;
    }
    if (dialog) dialog.hidden = !open;
    const toggle = get('[data-loop-key=open]');
    toggle.setAttribute('aria-expanded',String(open));
    get('[data-recipe]').textContent = `${title(recipe.screen)} · ${plate === 'both' ? '2 inks' : plate === 'key' ? 'Petrol' : 'Vermilion'}`;
    get('[data-drawer]').hidden = !proofs.length;
    get('[data-drawer]').textContent = 'Drawer (' + proofs.length + ') ↓';
    const query = recipeQuery(recipe);
    get<HTMLAnchorElement>('[data-shop]').href = `${prefix}marketplace/?example=press&${query}`;
    get<HTMLAnchorElement>('[data-back]').href = `../?${query}`;
  }
  function drawer() {
    const { proofs } = job.state;
    persistent = memory.save(job.state.recipe,plate,[...proofs.map(p => p.recipe),...prior]);
    if (preview) return;
    cards.abort(); cards = new AbortController();
    const compare = binocular();
    const nodes = proofs.map(({ image, recipe, number }) => {
      const card = paper(image,`#${number} · ${title(recipe.screen)} · ${recipe.register} px`,cards.signal,compare);
      const save = document.createElement('button'); save.type = 'button'; save.textContent = 'Save';
      save.addEventListener('click',() => exportSheet(image,recipe,'both'),{ signal:cards.signal });
      card.querySelector('figcaption')!.append(save);
      return card;
    });
    if (!current.number) nodes.unshift(paper(current.image,`Preview · ${title(current.recipe.screen)}`,cards.signal,compare));
    get('[data-table]').replaceChildren(...nodes);
    get('[data-drawer-label]').textContent = proofs.length ? 'Move across a print or use the arrow keys. The lenses track the same spot. The drawer keeps your last four prints ' + (persistent ? 'in this tab.' : 'on this page.') : 'Inspect the moth with the loupe. Print a sheet to keep it here, then swap the screen and print again.';
  }
  async function refresh(commit = false) {
    const next = await job.expose(plate,commit);
    if (!next || signal.aborted) return;
    current = next;
    detail?.replaceChildren(); // Past inspection does not authorize another crop.
    bench.preview(next.image,next.recipe.screen);
    if (commit) await bench.strike(); else bench.reset();
    if (!signal.aborted) drawer();
  }
  function setBusy(value: boolean) {
    busy = value;
    if (busy) root.setAttribute('aria-busy','true');
    else root.removeAttribute('aria-busy');
    // Keep focus, but never carry an inspector command across a change of
    // service. In particular, a pending Revoke must not become a Grant.
    if (!dialog) return;
    for (const button of dialog.querySelectorAll('button')) button.setAttribute('aria-disabled',String(busy));
  }
  async function handle(action: Action | 'register', value?: number) {
    if (signal.aborted) return;
    if (!busy && action === 'register' && value === job.state.recipe.register) return;
    if (busy) {
      if (action === 'grant' || action === 'read' || action === 'reject') return;
      // A quick second pull during the swap should finish the next print, not vanish.
      if (action === 'register' && pending.at(-1)?.action === 'register') pending.pop();
      if (pending.length < 3) {
        pending.push({action,value});
        message.textContent = action === 'print' ? 'Next proof queued.' : 'Queued · ' + pending.length;
      } else message.textContent = 'Queue full. Let the press finish.';
      return;
    }
    setBusy(true);
    if (!preview && ['copy','reset','register','align','swap'].includes(action)) get('[data-link-fallback]').replaceChildren();
    try {
      if (action === 'open') {
        open = !open; render(); await bench.open(open);
        message.textContent = open ? 'Screen socket exposed. Inspect it below.' : 'Ready to print.';
      } else if (action === 'inspect' && open) {
        dialog?.focus();
      } else if (action === 'grant' || action === 'read' || action === 'reject') {
        if (!open || !detail) return;
        if (action === 'grant') { job.grant(!job.state.granted); detail?.replaceChildren(); }
        if (action === 'reject') await job.swap('incompatible');
        if (action === 'read') {
          const slide = job.readDetail();
          if (slide) {
            const fragment = document.createElement('canvas');
            fragment.width = slide.width; fragment.height = slide.height;
            fragment.getContext('2d')!.drawImage(current.image,slide.x,slide.y,slide.width,slide.height,0,0,slide.width,slide.height);
            detail.replaceChildren(fragment);
          }
        }
        message.textContent = job.state.last;
      } else if (action === 'copy') {
        const query = recipeQuery(job.state.recipe);
        const url = new URL(`./?example=press&${query}`,location.href);
        try { await navigator.clipboard.writeText(url.href); message.textContent = 'Recipe link copied.'; }
        catch {
          const field = document.createElement('input');
          field.setAttribute('aria-label','Select and copy recipe link');
          field.readOnly = true; field.value = url.href;
          get('[data-link-fallback]').replaceChildren(field); field.focus(); field.select();
          message.textContent = 'Select and copy the link in the drawer.';
        }
      } else if (action === 'export') {
        exportSheet(current.image,current.recipe,plate);
      } else {
        if (action === 'print') {
          plate = 'both'; message.textContent = 'Feeding paper…';
          await refresh(true);
          message.textContent = preview ? `${title(current.recipe.screen)} print ready.` : `Proof #${current.number} in the drawer ↓`;
        } else if (action === 'swap') {
          const next = other(job.state.recipe.screen);
          message.textContent = 'Changing screens…';
          await bench.swap(async () => {
            await job.swap(next,plate); detail?.replaceChildren(); await refresh();
          });
          message.textContent = 'Same moth. Print again to compare.';
        } else {
          if (action === 'clear') job.clear();
          else if (action === 'reset') {
            if (job.state.recipe.screen !== defaults.screen) await job.swap(defaults.screen);
            job.register(0); job.grant(false); detail?.replaceChildren(); plate = 'both';
          } else if (action === 'register' || action === 'align') job.register(value ?? 0);
          else if (action === 'key' || action === 'both' || action === 'spot') plate = action;
          await refresh(); message.textContent = job.state.last;
        }
        if (!signal.aborted) {
          const path = location.pathname + '?' + (prefix === './' ? '' : 'example=press&') + recipeQuery(job.state.recipe);
          history.replaceState(history.state,'',path+location.hash);
        }
      }
    } catch { message.textContent = 'Operation stopped. Previous proofs are safe.'; }
    finally {
      setBusy(false); render();
      const command = pending.shift();
      if (command) void handle(command.action, command.value);
    }
  }
  // Reprint the bounded recipe log with fresh, unprivileged handles. No image or grant is deserialized.
  for (const sheet of replay.slice().reverse()) {
    if (signal.aborted) return;
    if (sheet.screen !== job.state.recipe.screen) await job.swap(sheet.screen);
    job.register(sheet.register); await job.expose('both',true);
  }
  if (job.state.recipe.screen !== initial.screen) await job.swap(initial.screen);
  if (job.state.recipe.register !== initial.register) job.register(initial.register);
  if (first) {
    current = first; bench.preview(first.image,initial.screen); drawer();
  } else await refresh();
  if (signal.aborted) return;
  render(); bench.connect();
  message.textContent = preview ? 'Live TypeScript demo · Swap the renderer, keep the artwork.' :
    replay.length ? 'Reprinted from recipes in this tab.' : 'Pull the lever, then swap the screen.';
}

async function mountFigure(root: HTMLElement, signal: AbortSignal) {
  const { register } = parseRecipe(new URLSearchParams(location.search));
  const target = root.closest('figure')!.querySelector<HTMLAnchorElement>('figcaption a')!;
  const destination = new URL(target.href);
  const jobs = await Promise.all((['halftone','engraving'] as Screen[]).map(screen => createJob({ screen, register },expose)));
  const controlsRoot = document.createElement('div'), pair = document.createElement('div');
  pair.className = 'press-table'; controlsRoot.className = 'figure-controls';
  let plate: Plate = 'both', cards = new AbortController();
  const binding = bind(createDomSurface({ root: controlsRoot, signal }), (action,value) => {
    if (action === 'register' && value === jobs[0]!.state.recipe.register) return;
    if (action === 'align' || action === 'register') jobs.forEach(job => job.register(value ?? 0));
    else if (action === 'key' || action === 'spot' || action === 'both') plate = action;
    void paint();
  });
  const dispose = () => { cards.abort(); void binding.dispose(); jobs.forEach(job => { void job.dispose(); }); };
  if (signal.aborted) return dispose();
  signal.addEventListener('abort',dispose,{ once:true });
  async function paint() {
    const result = await Promise.all(jobs.map(job => job.expose(plate)));
    if (signal.aborted || result.some(proof => !proof)) return;
    cards.abort(); cards = new AbortController();
    const compare = binocular();
    pair.replaceChildren(...result.map(p => paper(p!.image,title(p!.recipe.screen),cards.signal,compare)));
    const value = jobs[0]!.state.recipe.register;
    destination.searchParams.set('register',String(value));
    target.href = destination.href;
    const link = new URL(location.href);
    if (value) link.searchParams.set('register',String(value));
    else link.searchParams.delete('register');
    if (link.href !== location.href) history.replaceState(history.state,'',link.href);
    void binding.render(controls({ ...jobs[0]!.state, open:false, plate, count:0 },'figure'));
  }
  await paint();
  if (!signal.aborted) {
    const hint = document.createElement('p');
    hint.className = 'blog-meta';
    hint.textContent = 'Point at a print or use the arrow keys. Both lenses follow the same spot.';
    root.replaceChildren(pair,hint,controlsRoot);
  }
}

export function startPress(root: HTMLElement) {
  const owner = new AbortController();
  // A native range normally commits on release. Send intermediate values
  // through the same Loop change path while the operator slides the plate.
  root.addEventListener('input', e => {
    const field = e.target;
    if (field instanceof HTMLInputElement && field.type === 'range' && field.dataset.loopKey === 'register') {
      field.dispatchEvent(new Event('change',{ bubbles:true }));
    }
  },{signal:owner.signal});
  const mount = root.hasAttribute('data-press') ? mountPress : mountFigure;
  void mount(root,owner.signal).catch(() => {
    if (!owner.signal.aborted) {
      owner.abort(); delete root.dataset.live;
      const status = root.querySelector('[data-message]');
      if (status) status.textContent = 'Still view · live printing needs 2D canvas and image support.';
    }
  });
  return () => owner.abort();
}
