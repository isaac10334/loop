/** Orthographic Blender assemblies and live paper. All transforms are in camera space. */
import geometry from './machine/geometry.json';
import { clamp, crank, ease, feedSheet, pct, point, pull, shift } from './travel';
import type { Screen } from './art';

const { width, feed, origin, rail, lift, pivot, grip, latch } = geometry;
export async function machine(root: HTMLElement, prefix: string, signal: AbortSignal) {
  const model = root.querySelector<HTMLElement>('.press-model')!;
  const stage = root.querySelector<HTMLElement>('.press-stage')!;
  const decoding: Promise<void>[] = [];
  function image(name: keyof typeof geometry.bounds) {
    // The pivot stays in full camera space. Only the painted area is decoded.
    const pass = document.createElement('div');
    pass.className = `pass-${name}`;
    const img = new Image();
    img.src = `${prefix}press/machine/${name}.webp`;
    img.alt = '';
    img.draggable = false;
    const [left,top,width,height] = geometry.bounds[name].map(pct);
    Object.assign(img.style, { left,top,width,height });
    pass.append(img);
    decoding.push(img.decode());
    return pass;
  }
  const bed = image('bed'), optics = image('optics'), lever = image('throw'), palm = image('palm');
  const dots = image('dots'), lines = image('lines'), wheel = image('latch');
  const tray = document.createElement('div'); tray.className = 'pass-tray';
  const plane = document.createElement('div'); plane.className = 'pass-plane';
  const sheet = document.createElement('canvas'); sheet.width = 1200; sheet.height = 960;
  plane.append(sheet);
  const context = sheet.getContext('2d');
  if (!context) throw Error('2D canvas unavailable');
  const columns = image('rams'), shadow = image('shadow');
  await Promise.all(decoding);
  if (signal.aborted) throw Error('Press closed');
  tray.append(dots,lines,wheel);
  model.replaceChildren(shadow,columns,bed,plane,tray,optics,lever,palm);
  lever.style.transformOrigin = point(pivot);
  wheel.style.transformOrigin = point(latch);
  // The plane is as wide as the camera frame. Its height is .8×width, frame height .9×width.
  plane.style.left = pct(origin[0]!); plane.style.top = pct(origin[1]!);
  plane.style.transform = `matrix(${width[0]},${width[1]! * .9},${feed[0]! / .8},${feed[1]! * .9 / .8},0,0)`;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let keyboard = false, open = false, previewStroke = 0, previewSlide = 0;
  let active = false, traveling = false, settled = false;
  root.addEventListener('keydown', () => { keyboard = true; }, { signal, capture: true });
  root.addEventListener('pointerdown', () => { keyboard = false; }, { signal, capture: true });
  function stroke(amount: number) {
    const { arm, grip } = crank(amount);
    lever.style.transform = arm; palm.style.transform = grip;
  }
  function paper(advance: number) { sheet.style.transform = `translateY(${pct(-.28*(1-advance))})`; }
  function position(raise: number, slide: number, unlocked: number) {
    columns.style.transform = optics.style.transform = shift(lift,raise);
    tray.style.transform = shift(rail,slide);
    wheel.style.transform = `rotate(${unlocked*82}deg)`;
    tray.style.filter = `drop-shadow(0 ${4+8*slide}px ${4+slide*4}px #23191165)`;
  }
  function locate(name: string, xy: number[], offset = 0) {
    const y = open ? .048 : 0;
    stage.style.setProperty(`--${name}-x`,pct(xy[0]!+offset*rail[0]!));
    stage.style.setProperty(`--${name}-y`,pct(xy[1]!+offset*rail[1]!+y));
  }
  function project() {
    locate('grip',grip); locate('latch',latch,open ? .52 : 0);
    model.style.transform = open ? 'translateY(4.8%)' : '';
  }
  project(); position(0,0,0); paper(0);
  // Cancel idle work outright on teardown. One finite motion at a time; never a render loop at rest.
  function animate(ms: number, paint: (n: number) => void) {
    return new Promise<void>(resolve => {
      if (signal.aborted) return resolve();
      if (reduced.matches || keyboard) { paint(1); return resolve(); }
      let frame: number;
      const end = () => { cancelAnimationFrame(frame); signal.removeEventListener('abort',end); resolve(); };
      const start = performance.now();
      const tick = (now: number) => {
        const n = reduced.matches || document.hidden ? 1 : clamp((now-start)/ms);
        paint(n);
        if (n < 1) frame = requestAnimationFrame(tick); else end();
      };
      signal.addEventListener('abort',end,{ once:true });
      frame = requestAnimationFrame(tick);
    });
  }
  // Pointer sampling belongs to the host. A completed detent clicks the very same Loop control.
  // A short tap is native; a reversed scrub or a lost capture cancels before any semantic event.
  function connect(key: 'print'|'swap') {
    const button = stage.querySelector<HTMLButtonElement>(`[data-loop-key=${key}]`)!;
    let drag: { id: number; x: number; y: number; width: number } | undefined;
    let moved = false, suppress = false;
    const restore = () => {
      if (!drag) return;
      drag = undefined; previewSlide = previewStroke = 0;
      stroke(0); position(+open, open ? .52 : 0,+open);
      stage.classList.remove('dragging');
    };
    button.addEventListener('pointerdown',e => {
      suppress = false;
      if (e.button || !e.isPrimary || active || traveling || root.hasAttribute('aria-busy')) return;
      drag = { id:e.pointerId, x:e.clientX, y:e.clientY, width:model.getBoundingClientRect().width };
      button.setPointerCapture(e.pointerId); moved = false;
    },{signal});
    button.addEventListener('pointermove',e => {
      if (!drag || drag.id !== e.pointerId) return;
      const dx = e.clientX-drag.x, dy = e.clientY-drag.y;
      if (!moved && Math.hypot(dx,dy) < 6) return;
      moved = true; stage.classList.add('dragging');
      const n = clamp((-.59*dx + .81*dy) / (.23 * drag.width));
      if (key === 'print') {
        previewStroke = n;
        if (!reduced.matches) stroke(n);
      } else {
        previewSlide = n;
        if (!reduced.matches) position(open ? 1 : n*.14,open ? .52+n*.48 : n,ease(n*5));
      }
    },{signal});
    button.addEventListener('pointerup',e => {
      if (drag?.id !== e.pointerId) return;
      const commit = moved && Math.max(previewSlide,previewStroke) > .42;
      suppress = moved;
      if (!commit) return restore();
      drag = undefined; stage.classList.remove('dragging'); button.click();
    },{signal});
    button.addEventListener('click',e => {
      if (suppress && e.detail) { e.preventDefault(); e.stopImmediatePropagation(); suppress = false; }
    },{signal,capture:true});
    button.addEventListener('lostpointercapture',restore,{signal});
    button.addEventListener('pointercancel',restore,{signal});
  }
  return {
    connect() { connect('print'); connect('swap'); },
    preview(canvas: HTMLCanvasElement, screen: Screen) {
      context.drawImage(canvas, 0, 0);
      dots.hidden = screen !== 'halftone'; lines.hidden = screen !== 'engraving';
      tray.dataset.screen = screen;
      root.dataset.live = '';
    },
    async open(value: boolean) {
      traveling = true; open = value; project();
      root.classList.toggle('is-open', open);
      await animate(360, n => {
        const t = open ? n : 1-n;
        position(ease(t*1.3),.52*ease((t-.19)/.81),ease(t/.34));
      });
      traveling = false;
    },
    async swap(change: () => Promise<void>) {
      active = true; stage.classList.add('substituting');
      const home = open ? .52 : 0;
      const start = previewSlide; previewSlide = 0;
      function slide(t: number) {
        const n = ease((t-.16)/.65);
        position(open ? 1 : .14*ease(t*3),home+(1-home)*n,open ? 1 : ease(t/.21));
        tray.style.opacity = String(1-ease((t-.81)/.19));
      }
      await animate(416*(1-.68*start),n => slide(.68*start+(1-.68*start)*n));
      try {
        if (!signal.aborted) await change();
      } finally {
        await animate(371,n => slide(1-n));
        stage.classList.remove('substituting'); active = false;
      }
    },
    async strike() {
      active = true; stage.classList.add('printing');
      const start = previewStroke; previewStroke = 0;
      if (settled) paper(0);
      await animate(690,n => {
        stroke(n < .46 ? start+(1-start)*pull(n) : pull(n));
        paper(feedSheet(n));
        if (open) position(1-pull(n),.52*(1-pull(n)),1-pull(n));
      });
      settled = true; active = false; stage.classList.remove('printing');
    },
    reset() { settled = false; paper(0); },
  };
}
