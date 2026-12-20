/** Retained Loop controls. No browser-owned secrets, file handles or URLs in frames. */
import { createDomSurface } from '@loop-kit/host-browser';
import { h, type UiEvent, type UiNode } from '@loop-kit/ui';

export const text = (key: string, text: string) => h('text', { key, text });
export const button = (key: string, text: string, label = text, disabled = false) =>
  h('button', { key, text, label, disabled });
export const row = (key: string, ...children: UiNode[]) => h('row', { key }, ...children);
export const column = (key: string, ...children: UiNode[]) => h('column', { key }, ...children);
export function clipText(raw: string, max = 3800) {
  return raw.length <= max ? raw : `${raw.slice(0, max - 2)}…`;
}

export function panel(doc: Document, signal: AbortSignal, onEvent: (event: UiEvent) => void) {
  const root = doc.createElement('div');
  const surface = createDomSurface({ root, signal });
  const encoder = new TextEncoder();
  let revision = 0;
  void (async () => {
    while (!signal.aborted) {
      const event = await surface.nextEvent();
      if (!event || signal.aborted) break;
      if (event.revision === revision - 1) onEvent(event);
    }
  })();
  return {
    root,
    commit(node: UiNode): boolean {
      if (signal.aborted) return false;
      const frame = { revision, root: node };
      // Wire bytes, not JS string length. Never truncate an actionable review.
      if (encoder.encode(JSON.stringify(frame)).byteLength > 64 * 1024) return false;
      try {
        void surface.render(frame); // Validation and DOM commit are synchronous.
      } catch (error) {
        if (error instanceof TypeError) return false;
        throw error;
      }
      revision++;
      return true;
    },
    find(key: string) { return root.querySelector<HTMLElement>(`[data-loop-key="${key}"]`); },
  };
}
