/** Passive paint only. The host keeps focus, capture, hit testing and activation. */
export function mountResin(signal: AbortSignal): void {
  const root = document.documentElement;
  const reduced = matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)');
  const options = { capture: true, passive: true, signal };
  let face: HTMLElement | undefined;
  let input: number | string | undefined;
  let previousX = 0, previousTime = 0;
  let frame = 0, last = 0, settleBy = 0, sink = 0, velocity = 0, target = 0;

  function clear() {
    cancelAnimationFrame(frame);
    frame = last = sink = velocity = target = 0;
    for (const name of ['--resin-x', '--resin-y', '--resin-sink']) face?.style.removeProperty(name);
    face = input = undefined;
  }

  function animate(time: number) {
    frame = 0;
    if (!face?.isConnected) return clear();
    // Semi-implicit spring in px and seconds. Bound elapsed time and subdivide
    // long frames so a suspended tab cannot produce a large rebound.
    let remaining = Math.min(0.04, (time - last) / 1000);
    last = time;
    const soft = root.dataset.loopMotion === 'soft';
    const stiffness = soft ? 520 : 1450;
    const damping = soft ? 24 : 48;
    while (remaining > 0) {
      const dt = Math.min(remaining, 1 / 120);
      velocity += (stiffness * (target - sink) - damping * velocity) * dt;
      sink = Math.max(-0.5, Math.min(3, sink + velocity * dt));
      remaining -= dt;
    }
    if (time >= settleBy || (Math.abs(target - sink) < 0.01 && Math.abs(velocity) < 0.2)) {
      if (!target) return clear();
      sink = target;
      velocity = 0;
    } else frame = requestAnimationFrame(animate);
    face.style.setProperty('--resin-sink', sink.toFixed(2) + 'px');
  }

  function press(depth: number, speed = 0) {
    depth *= root.dataset.loopMotion === 'soft' ? 1.2 : 0.72;
    if (depth === target && !speed) return;
    settleBy = performance.now() + 400;
    velocity = Math.min(30, velocity + Math.min(10, speed * 8));
    // Even a tap shorter than one frame should leave a release impulse.
    if (depth && !target) {
      sink = 0.9;
      face?.style.setProperty('--resin-sink', '0.9px');
    }
    target = depth;
    if (!frame) {
      last = performance.now();
      frame = requestAnimationFrame(animate);
    }
  }

  function surface(event: Event) {
    if (reduced.matches || root.dataset.loopMotion === 'off' || !(event.target instanceof Element)) return;
    const element = event.target.closest<HTMLElement>('button,a,[data-scrub]');
    if (element?.closest('[data-loop-palette]')?.getAttribute('data-loop-palette') === 'resin'
      && getComputedStyle(element).getPropertyValue('--resin-face')) return element;
  }

  function light(event: PointerEvent) {
    if (!face) return;
    const box = face.getBoundingClientRect();
    const percent = (value: number) => Math.max(0, Math.min(100, value * 100)).toFixed(1) + '%';
    face.style.setProperty('--resin-x', percent((event.clientX - box.left) / box.width));
    face.style.setProperty('--resin-y', percent((event.clientY - box.top) / box.height));
    if (input === event.pointerId) {
      // A quick traverse loads the spring briefly, including on mice whose
      // pressure stays fixed at 0.5. Never infer speed across gestures.
      const speed = event.type === 'pointermove'
        ? Math.abs(event.clientX - previousX) / Math.max(1, event.timeStamp - previousTime) : 0;
      previousX = event.clientX;
      previousTime = event.timeStamp;
      press(1.6 + 1.2 * event.pressure, speed);
    }
  }

  function release(id: number | string) {
    if (input !== id) return;
    input = undefined;
    press(0);
  }

  document.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    clear();
    face = surface(event);
    if (!face) return;
    input = event.pointerId;
    light(event);
  }, options);
  document.addEventListener('pointermove', event => {
    if (!event.isPrimary) return;
    if (input === undefined && !frame && !event.buttons) {
      if (!face) face = surface(event);
      light(event);
    } else if (input === event.pointerId) light(event);
  }, options);
  document.addEventListener('pointerout', event => {
    if (input === event.pointerId && !event.relatedTarget && !face?.hasPointerCapture(event.pointerId)) return clear();
    if (!frame && input === undefined && face && !face.contains(event.relatedTarget as Node | null)) clear();
  }, options);
  document.addEventListener('pointerup', event => release(event.pointerId), options);
  document.addEventListener('pointercancel', event => { if (input === event.pointerId) clear(); }, options);
  document.addEventListener('lostpointercapture', event => { if (input === event.pointerId) clear(); }, options);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') return clear();
    if (event.repeat || !['Enter', ' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    clear();
    face = surface(event);
    if (!face || (event.key.startsWith('Arrow') && !face.hasAttribute('data-scrub'))) return clear();
    input = event.key;
    press(2.3);
  }, options);
  document.addEventListener('keyup', event => release(event.key), options);
  document.addEventListener('focusout', () => { if (typeof input === 'string') clear(); }, options);
  document.addEventListener('visibilitychange', clear, options);
  window.addEventListener('blur', clear, { signal });
  reduced.addEventListener('change', clear, { signal });
  const observer = new MutationObserver(clear);
  observer.observe(root, { attributeFilter: ['data-loop-motion', 'data-loop-palette'] });
  signal.addEventListener('abort', () => { observer.disconnect(); clear(); }, { once: true });
}
