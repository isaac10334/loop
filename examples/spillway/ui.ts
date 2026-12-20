import { type State, type Action, MAX_EDITS, pages, totals } from './basin.js';
import { preview, current as matches, rebase, type Proposal } from './preview.js';
import { surfacePolicy } from './surface.js';
import type { MaterialMode } from './material-cache.js';
import { createFieldRenderer } from './field-renderer.js';
import { survey } from './map.js';

type World = {
  rules: 1 | 2;
  revision: number;
  state: State;
  role: 'editor' | 'observer';
  generation: number;
  blocked?: boolean;
};
type Tool = 'dig' | 'fill';
type Command = Tool | 'flow';
type V = [number, number, number];
const defaults: Record<Command, string> = { dig: 'd', fill: 'f', flow: 'w' };
const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V, b: V): V => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: V): V => {
  const n = Math.hypot(...a);
  return [a[0] / n, a[1] / n, a[2] / n];
};

/** Host retains authorization, world ordering and transport ownership. */
export async function mount(
  kernel: string,
  worldId: string,
  submit: (action: Action, base: number) => Promise<void>,
): Promise<{ update: (world: World) => void; disconnected: (reason: string) => void; close: () => void }> {
  const root = document.querySelector<HTMLElement>('[data-app="spillway"]');
  if (!root) throw new Error('Spillway root not found');
  const el = <T extends Element>(selector: string): T => {
    const node = root.querySelector<T>(selector);
    if (!node) throw new Error(`Missing ${selector}`);
    return node;
  };
  let canvas = el<HTMLCanvasElement>('[data-board]');
  const text = (selector: string, value: string | number) => {
    el<HTMLElement>(selector).textContent = String(value);
  };
  const abort = new AbortController(),
    opts = { signal: abort.signal };
  type Controls = {
    select(slot: number, tool: Tool): void;
    begin(slot: number, tool: Tool, x: number, y: number, revision: number): void;
    end(slot: number, x: number, y: number, revision: number): Tool | undefined;
    cancel(): void;
  };
  let controls: Controls | undefined;
  if (document.documentElement.hasAttribute('data-inspector')) {
    const entry = '/controls.js';
    const profile = await import(entry);
    controls = profile.install(el('[data-controls]'), worldId, abort.signal);
  }
  let world: World | undefined,
    connected = false,
    closed = false,
    pending = false,
    selection = 27,
    tool: Tool = 'dig',
    angle = Math.PI / 4;
  let drag: { pointer: number; revision: number; generation: number; slot: number | null } | undefined;
  let remapping: Command | undefined;
  let draft: Proposal | undefined,
    comparing = false;
  const visible = () => (draft && comparing ? draft.after : world!.state);
  let keys: Record<Command, string> = { ...defaults };
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem('spillway.shortcuts.v1') || 'null');
    if (saved && typeof saved === 'object') {
      const candidate = saved as Record<string, unknown>;
      const values = [candidate.dig, candidate.fill, candidate.flow];
      if (values.every((v) => typeof v === 'string' && /^[a-z0-9]$/.test(v)) && new Set(values).size === 3)
        keys = {
          dig: candidate.dig as string,
          fill: candidate.fill as string,
          flow: candidate.flow as string,
        };
    }
  } catch {
    /* Storage is optional. */
  }
  const keyLabels = () =>
    root.querySelectorAll<HTMLElement>('[data-key-label]').forEach((node) => {
      const command = node.dataset.keyLabel as Command;
      node.textContent = keys[command].toUpperCase();
    });
  const camera = () => ({
    eye: [Math.sin(angle) * 12, 10, Math.cos(angle) * 12] as V,
    target: [0, -0.45, 0] as V,
    fovY: 0.72,
  });
  let renderer: Awaited<ReturnType<typeof createFieldRenderer>> | undefined;
  let chart: ReturnType<typeof survey> | undefined;
  const switchToMap = () => {
    if (closed || chart) return;
    const replacement = canvas.cloneNode(false) as HTMLCanvasElement;
    canvas.replaceWith(replacement);
    canvas = replacement;
    chart = survey(canvas);
    renderer?.close();
    renderer = undefined;
    text('[data-render-status]', '');
    text('[data-render-work]', '2D MAP · GROUND / WATER');
    root.querySelectorAll<HTMLButtonElement>('[data-orbit],[data-mode]').forEach((b) => (b.disabled = true));
    text('[data-material-status]', '2D survey · WebGPU unavailable.');
    el<HTMLElement>('[data-proposal]').hidden = true;
  };
  try {
    renderer = await createFieldRenderer(canvas, kernel);
    text('[data-render-status]', '');
  } catch {
    switchToMap();
  }
  const render = () => {
    if (!world || closed) return;
    if (chart) {
      chart.draw(visible());
      return;
    }
    if (!renderer) return;
    try {
      const counters = renderer.draw(pages(visible()), camera());
      text(
        '[data-render-work]',
        `WEBGPU · ${counters.pageDrawCalls} PAGES · ${counters.descriptorBytes} B CHANGED`,
      );
      canvas.dataset.work = JSON.stringify(counters);
    } catch (error) {
      text(
        '[data-render-status]',
        `Field unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  const modes = root.querySelectorAll<HTMLButtonElement>('[data-mode]');
  const file = el<HTMLInputElement>('[data-table]'),
    applyMode = el<HTMLButtonElement>('[data-try]'),
    restoreMode = el<HTMLButtonElement>('[data-back]');
  let request = 0,
    proposal: ReturnType<typeof surfacePolicy> | undefined,
    previous: MaterialMode | undefined;
  function syncProposal() {
    applyMode.disabled = !proposal || !renderer;
    restoreMode.disabled = !previous || !renderer;
    if (proposal && renderer) {
      const current = renderer.materialStats().active;
      const next = proposal.modes[['natural', 'survey', 'clay'].indexOf(current)]!;
      text('[data-diff]', `${proposal.label} · ${current} → ${next}. Only the mesh pipeline changes.`);
    }
  }
  file.addEventListener(
    'change',
    async () => {
      const source = file.files?.[0],
        ticket = ++request;
      proposal = undefined;
      syncProposal();
      text('[data-diff]', '');
      if (!source) return;
      try {
        if (source.size > 4096) throw Error('Too large');
        const next = surfacePolicy(JSON.parse(await source.text()));
        if (closed || ticket !== request) return;
        proposal = next;
        syncProposal();
      } catch {
        if (!closed && ticket === request)
          text('[data-diff]', 'Unsupported surface table. Current view unchanged.');
      }
    },
    opts,
  );
  async function choose(mode: MaterialMode, restore = false) {
    if (!renderer || chart) return;
    cancelDrag();
    const current = renderer,
      prior = current.materialStats().active;
    text('[data-material-status]', `Preparing ${mode}…`);
    try {
      const result = await current.setMaterial({ version: 1, mode }, abort.signal);
      if (closed || chart || result !== 'published') return;
      if (restore) previous = undefined;
      else if (prior !== mode) previous = prior;
      for (const b of modes) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
      render();
      syncProposal();
      const stats = current.materialStats();
      text(
        '[data-material-status]',
        `${mode} · ${stats.meshPipelines} surface builds · ${stats.hits} cache hits`,
      );
    } catch {
      if (!closed && !chart)
        text('[data-material-status]', 'Material unavailable. Previous surface retained.');
    }
  }
  applyMode.addEventListener(
    'click',
    () => {
      if (!proposal || !renderer) return;
      void choose(proposal.modes[['natural', 'survey', 'clay'].indexOf(renderer.materialStats().active)]!);
    },
    opts,
  );
  restoreMode.addEventListener(
    'click',
    () => {
      if (previous) void choose(previous, true);
    },
    opts,
  );
  for (const button of modes) {
    button.disabled = !renderer;
    button.addEventListener(
      'click',
      () => {
        const mode = button.dataset.mode;
        if (mode === 'natural' || mode === 'survey' || mode === 'clay') void choose(mode);
      },
      opts,
    );
  }
  if (renderer)
    void renderer.lost.then(() => {
      if (!closed) {
        cancelDrag();
        resize.disconnect();
        switchToMap();
        wireCanvas();
        resize.observe(canvas);
        refresh();
        render();
        message('Graphics device lost. Showing a 2D survey instead.');
      }
    });
  const cancelDrag = () => {
    controls?.cancel();
    if (drag) {
      const id = drag.pointer;
      drag = undefined;
      if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    }
  };
  const message = (value: string) => text('[data-message]', value);
  const refresh = () => {
    const canSend = !!world && connected && world.role === 'editor' && !world.blocked && !pending;
    const enabled = canSend && !draft;
    const command = (name: string) => el<HTMLButtonElement>(`[data-${name}]`);
    command('stage').disabled = !world || !connected || pending || !!draft || !!world.blocked;
    command('compare').disabled = command('discard').disabled = !draft;
    command('compare').textContent = comparing ? 'Show live' : 'Show preview';
    const fresh = !!world && !!draft && matches(world, draft);
    command('rebase').disabled = !world || !draft || !connected || fresh;
    command('promote').disabled = !canSend || !fresh;
    root.toggleAttribute('data-preview', comparing);
    text('[data-field-title]', comparing ? 'PRIVATE PREVIEW' : 'LIVE FIELD');
    if (draft && draft.action.kind !== 'flow') {
      const slot = draft.action.slot;
      text(
        '[data-private-state]',
        `Tile ${slot} · ${draft.action.kind} at v${draft.base.revision} · ${draft.base.state.height[slot]} → ${draft.after.height[slot]}. ${fresh ? 'Shared ground unchanged.' : 'World changed. Rebase or discard.'}`,
      );
    } else text('[data-private-state]', '');
    text(
      '[data-connection]',
      !connected
        ? 'World disconnected'
        : world?.revision === MAX_EDITS
          ? 'Log full · read only'
          : 'World connected',
    );
    text('[data-status]', connected ? 'Online' : 'Offline');
    text('[data-role]', world ? world.role : '—');
    text('[data-revision]', world?.revision ?? '—');
    text('[data-generation]', world?.generation ?? '—');
    text(
      '[data-policy]',
      world ? `Flow ${world.rules} · minimum drop ${world.rules}/16` : 'Waiting for rules',
    );
    text('[data-slot]', selection);
    text('[data-coordinates]', `ROW ${Math.floor(selection / 8) + 1} · COLUMN ${(selection % 8) + 1}`);
    text('[data-angle]', `${Math.round(((angle * 180) / Math.PI + 360) % 360)}°`);
    root
      .querySelectorAll<HTMLButtonElement>('[data-tool]')
      .forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.tool === tool)));
    const apply = el<HTMLButtonElement>('[data-apply]');
    apply.innerHTML = `${tool === 'dig' ? 'Dig' : 'Fill'} tile ${selection} <span>↗</span>`;
    const valid =
      !!world &&
      (tool === 'dig'
        ? world.state.height[selection] > 0
        : world.state.spoil > 0 && world.state.height[selection] < 32);
    apply.disabled = !enabled || !valid;
    el<HTMLButtonElement>('[data-flow]').disabled = !enabled;
    if (world) {
      const state = visible(),
        inventory = totals(state);
      text('[data-height]', state.height[selection]);
      text('[data-water]', state.water[selection]);
      text('[data-spoil]', inventory.spoil);
      text('[data-earth]', inventory.earth);
      text('[data-total-water]', inventory.water);
      const marker = el<HTMLElement>('[data-selection-marker]'),
        cam = camera(),
        forward = norm(sub(cam.target, cam.eye)),
        right = norm(cross([0, 1, 0], forward)),
        up = cross(forward, right);
      const xx = (selection % 8) - 3.5,
        zz = Math.floor(selection / 8) - 3.5,
        yy = state.height[selection] / 16 + 0.025 * Math.sin(xx * 0.1) * Math.cos(zz * 0.1);
      const relative = sub([xx, yy, zz], cam.eye),
        depth = dot(relative, forward),
        rect = canvas.getBoundingClientRect();
      marker.hidden = depth <= 0 || !rect.width || !rect.height;
      if (!marker.hidden) {
        marker.style.left = `${(dot(relative, right) / depth / ((Math.tan(cam.fovY / 2) * rect.width) / rect.height) + 1) * 50}%`;
        marker.style.top = `${(1 - dot(relative, up) / depth / Math.tan(cam.fovY / 2)) * 50}%`;
      }
      if (chart) {
        marker.style.left = `${((selection % 8) + 0.5) * 12.5}%`;
        marker.style.top = `${(Math.floor(selection / 8) + 0.28) * 12.5}%`;
        text('[data-angle]', '2D');
      }
      const lowered = world.state.height[27] < 8,
        crossed = world.state.water.some((amount, i) => i % 8 > 3 && amount > 0);
      text('[data-goal-step]', crossed ? 'COMPLETE' : lowered ? '02 / 02' : '01 / 02');
      text('[data-goal-title]', crossed ? 'Water found a way.' : lowered ? 'Let it flow.' : 'Open the gate.');
      text(
        '[data-goal-copy]',
        crossed
          ? 'Water has reached the far side of the basin.'
          : lowered
            ? 'Run water one step at a time and watch the basin change.'
            : 'Select gate tile 27, dig it down, then run water to start a crossing.',
      );
      text(
        '[data-goal-detail]',
        crossed ? 'CROSSING OBSERVED' : lowered ? 'LOWER IT FURTHER IF NEEDED' : 'LOWER THE GATE, THEN FLOW',
      );
      el<HTMLElement>('[data-progress]').style.width = crossed ? '100%' : lowered ? '50%' : '0%';
    } else {
      text('[data-height]', '—');
      text('[data-water]', '—');
      text('[data-spoil]', '—');
    }
    controls?.select(selection, tool);
    keyLabels();
  };
  const commit = async (action: Action, base?: number) => {
    if (
      draft ||
      !world ||
      !connected ||
      world.role !== 'editor' ||
      world.blocked ||
      pending ||
      (base !== undefined && base !== world.revision)
    )
      return;
    cancelDrag();
    const revision = world.revision;
    pending = true;
    refresh();
    message(`Submitting ${action.kind} at revision ${revision}…`);
    try {
      await submit(action, revision);
      if (!closed)
        message(
          world && world.revision !== revision
            ? `Request submitted; world is at revision ${world.revision}.`
            : 'Request submitted. Waiting for the host world update.',
        );
    } catch (error) {
      if (!closed)
        message(
          `Request failed or was not confirmed: ${error instanceof Error ? error.message : String(error)}`,
        );
    } finally {
      pending = false;
      if (!closed) refresh();
    }
  };
  function compare(next: Proposal | undefined, show = !!next) {
    cancelDrag();
    draft = next;
    comparing = show;
    refresh();
    render();
  }
  el('[data-stage]').addEventListener(
    'click',
    () => {
      if (!world || draft || pending) return;
      try {
        compare(preview(world, { kind: tool, slot: selection }));
      } catch {
        message('This tile cannot take that edit.');
      }
    },
    opts,
  );
  el('[data-compare]').addEventListener(
    'click',
    () => {
      if (draft) compare(draft, !comparing);
    },
    opts,
  );
  el('[data-discard]').addEventListener('click', () => compare(undefined), opts);
  el('[data-rebase]').addEventListener(
    'click',
    () => {
      if (!draft || !world) return;
      try {
        compare(rebase(world, draft));
      } catch {
        message('The shared basin no longer permits this change. Discard or keep the earlier preview.');
      }
    },
    opts,
  );
  el('[data-promote]').addEventListener(
    'click',
    () => {
      if (
        !world ||
        !draft ||
        !matches(world, draft) ||
        pending ||
        world.blocked ||
        world.role !== 'editor' ||
        !connected
      )
        return;
      const next = draft;
      compare(undefined);
      void commit(next.action, next.base.revision);
    },
    opts,
  );
  // Ray/triangle intersection against the same 8×8 page mesh and camera basis as sceneUniform.
  const pick = (clientX: number, clientY: number): number | null => {
    if (!world) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const c = camera(),
      forward = norm(sub(c.target, c.eye)),
      right = norm(cross([0, 1, 0], forward)),
      up = cross(forward, right);
    const x =
      ((((clientX - rect.left) / rect.width) * 2 - 1) * Math.tan(c.fovY / 2) * rect.width) / rect.height;
    const y = (1 - ((clientY - rect.top) / rect.height) * 2) * Math.tan(c.fovY / 2);
    if (chart) return chart.pick(clientX, clientY);
    const ray = norm([
      forward[0] + right[0] * x + up[0] * y,
      forward[1] + right[1] * x + up[1] * y,
      forward[2] + right[2] * x + up[2] * y,
    ]);
    let nearest = Infinity,
      selected: number | null = null;
    const hit = (a: V, b: V, d: V, slot: number) => {
      const e1 = sub(b, a),
        e2 = sub(d, a),
        p = cross(ray, e2),
        det = dot(e1, p);
      if (Math.abs(det) < 1e-9) return;
      const inv = 1 / det,
        t = sub(c.eye, a),
        u = dot(t, p) * inv;
      if (u < 0 || u > 1) return;
      const q = cross(t, e1),
        v = dot(ray, q) * inv;
      if (v < 0 || u + v > 1) return;
      const distance = dot(e2, q) * inv;
      if (distance > 0 && distance < nearest) {
        nearest = distance;
        selected = slot;
      }
    };
    for (const page of pages(world.state)) {
      const vertex = (ix: number, iz: number): V => {
        const xx = page.origin[0] + (page.extent * ix) / page.cells,
          zz = page.origin[1] + (page.extent * iz) / page.cells;
        return [xx, page.baseHeight + page.amplitude * Math.sin(xx * 0.1) * Math.cos(zz * 0.1), zz];
      };
      for (let z = 0; z < page.cells; z++)
        for (let x = 0; x < page.cells; x++) {
          const a = vertex(x, z),
            b = vertex(x + 1, z),
            c = vertex(x, z + 1),
            d = vertex(x + 1, z + 1);
          hit(a, c, b, page.slot);
          hit(b, c, d, page.slot);
        }
    }
    return selected;
  };
  function wireCanvas() {
    canvas.addEventListener(
      'pointerdown',
      (event) => {
        if (
          event.button !== 0 ||
          !event.isPrimary ||
          !world ||
          !connected ||
          draft ||
          pending ||
          world.blocked ||
          drag
        )
          return;
        const slot = pick(event.clientX, event.clientY);
        if (slot === null) return;
        canvas.focus();
        selection = slot;
        controls?.begin(slot, tool, event.clientX, event.clientY, world.revision);
        drag = { pointer: event.pointerId, revision: world.revision, generation: world.generation, slot };
        canvas.setPointerCapture(event.pointerId);
        refresh();
      },
      opts,
    );
    canvas.addEventListener(
      'pointermove',
      (event) => {
        if (!drag || drag.pointer !== event.pointerId) return;
        drag.slot = pick(event.clientX, event.clientY);
        if (drag.slot !== null) {
          selection = drag.slot;
          refresh();
        }
      },
      opts,
    );
    canvas.addEventListener(
      'pointerup',
      (event) => {
        if (!drag || drag.pointer !== event.pointerId) return;
        const current = drag;
        const slot = pick(event.clientX, event.clientY);
        const kind =
          controls && slot !== null && world
            ? controls.end(slot, event.clientX, event.clientY, world.revision)
            : tool;
        cancelDrag();
        if (
          slot !== null &&
          world &&
          current.revision === world.revision &&
          current.generation === world.generation
        ) {
          selection = slot;
          refresh();
          if (kind) void commit({ kind, slot }, current.revision);
        }
      },
      opts,
    );
    canvas.addEventListener('pointercancel', cancelDrag, opts);
    canvas.addEventListener(
      'lostpointercapture',
      (event) => {
        if (drag?.pointer === event.pointerId) cancelDrag();
      },
      opts,
    );
  }
  wireCanvas();
  window.addEventListener('blur', cancelDrag, opts);
  document.addEventListener(
    'focusin',
    (event) => {
      if (event.target !== canvas) cancelDrag();
    },
    opts,
  );
  root.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((button) =>
    button.addEventListener(
      'click',
      () => {
        tool = button.dataset.tool as Tool;
        refresh();
      },
      opts,
    ),
  );
  el<HTMLButtonElement>('[data-apply]').addEventListener(
    'click',
    () => {
      void commit({ kind: tool, slot: selection });
    },
    opts,
  );
  el<HTMLButtonElement>('[data-flow]').addEventListener(
    'click',
    () => {
      void commit({ kind: 'flow' });
    },
    opts,
  );
  root.querySelectorAll<HTMLButtonElement>('[data-orbit]').forEach((button) =>
    button.addEventListener(
      'click',
      () => {
        cancelDrag();
        angle += (Number(button.dataset.orbit) * Math.PI) / 8;
        refresh();
        render();
      },
      opts,
    ),
  );
  root.querySelectorAll<HTMLButtonElement>('[data-remap]').forEach((button) =>
    button.addEventListener(
      'click',
      () => {
        remapping = button.dataset.remap as Command;
        text('[data-remap-status]', `Press a letter or number for ${remapping}; Escape cancels.`);
      },
      opts,
    ),
  );
  el<HTMLButtonElement>('[data-reset-keys]').addEventListener(
    'click',
    () => {
      keys = { ...defaults };
      remapping = undefined;
      try {
        sessionStorage.removeItem('spillway.shortcuts.v1');
      } catch {}
      keyLabels();
      text('[data-remap-status]', 'Default shortcuts restored.');
    },
    opts,
  );
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape') {
        cancelDrag();
        if (remapping) {
          remapping = undefined;
          text('[data-remap-status]', 'Remapping cancelled.');
        }
        return;
      }
      if (drag) {
        cancelDrag();
        return;
      }
      if (event.isComposing || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      if (remapping) {
        event.preventDefault();
        const key = event.key.toLowerCase();
        if (!/^[a-z0-9]$/.test(key) || event.ctrlKey || event.metaKey || event.altKey) {
          text('[data-remap-status]', 'Use one unmodified letter or number.');
          return;
        }
        if (Object.entries(keys).some(([name, value]) => name !== remapping && value === key)) {
          text('[data-remap-status]', 'That key is already assigned.');
          return;
        }
        keys[remapping] = key;
        remapping = undefined;
        try {
          sessionStorage.setItem('spillway.shortcuts.v1', JSON.stringify(keys));
        } catch {}
        keyLabels();
        text('[data-remap-status]', 'Shortcut changed for this view.');
        return;
      }
      if (
        event.target instanceof HTMLElement &&
        event.target.closest('[data-controls],[data-proposal],[data-private]')
      )
        return;
      if (
        event.target === canvas &&
        ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter', ' '].includes(event.key)
      ) {
        event.preventDefault();
        if (event.key === 'Enter' || event.key === ' ') void commit({ kind: tool, slot: selection });
        else {
          const row = Math.floor(selection / 8),
            col = selection % 8;
          selection =
            event.key === 'ArrowLeft'
              ? row * 8 + Math.max(0, col - 1)
              : event.key === 'ArrowRight'
                ? row * 8 + Math.min(7, col + 1)
                : event.key === 'ArrowUp'
                  ? Math.max(0, row - 1) * 8 + col
                  : Math.min(7, row + 1) * 8 + col;
          refresh();
        }
        return;
      }
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.repeat ||
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        event.target instanceof HTMLButtonElement ||
        (event.target instanceof HTMLElement && event.target.isContentEditable)
      )
        return;
      const key = event.key.toLowerCase();
      if (key === keys.flow) {
        event.preventDefault();
        void commit({ kind: 'flow' });
      } else if (key === keys.dig || key === keys.fill) {
        event.preventDefault();
        tool = key === keys.dig ? 'dig' : 'fill';
        refresh();
      }
    },
    opts,
  );
  const resize = new ResizeObserver(() => {
    cancelDrag();
    refresh();
    render();
  });
  resize.observe(canvas);
  refresh();
  return {
    update(next) {
      if (closed) return;
      if (drag && (drag.revision !== next.revision || drag.generation !== next.generation)) cancelDrag();
      const previousRevision = world?.revision;
      world = next;
      connected = true;
      refresh();
      if (previousRevision !== next.revision) render();
      if (previousRevision === undefined) message('Connected. Controls apply only to this view.');
      else if (previousRevision !== next.revision) message(`World updated to revision ${next.revision}.`);
    },
    disconnected(reason) {
      if (closed) return;
      cancelDrag();
      connected = false;
      refresh();
      message(`Disconnected: ${reason}`);
    },
    close() {
      if (closed) return;
      closed = true;
      cancelDrag();
      abort.abort();
      resize.disconnect();
      renderer?.close();
    },
  };
}
