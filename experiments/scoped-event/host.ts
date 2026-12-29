import type { Host, Subscription } from './binding';

// This native process has no DOM bridge. Never emulate clicks with EventTarget.
export const nativeHost: Host = { subscribe: () => 'unsupported-no-dom' };

/** Trusted fixture only. Give the consumer just subscribe, never the target map. */
export function browserHost(root: HTMLElement, targets: ReadonlyMap<string, HTMLButtonElement>,
  signal: AbortSignal): Host & { readonly pending: boolean } {
  let active: Subscription | undefined;
  let queued = false;
  return {
    get pending() { return queued; },
    subscribe(key, event, options, ...extra: unknown[]) {
      if (signal.aborted) return 'revoked';
      if (options !== 'default' || extra.length) return 'unsupported-overload';
      const button = targets.get(key);
      if (event !== 'click' || !button || !(button instanceof HTMLButtonElement)) return 'denied';
      const inScope = () => root.isConnected && root.contains(button) && targets.get(key) === button;
      if (!inScope()) return 'denied';
      if (active) return 'busy';

      let closed: 'disposed' | 'revoked' | undefined;
      function close(reason: 'disposed' | 'revoked') {
        if (closed) return;
        closed = reason;
        queued = false;
        active = undefined;
        button!.removeEventListener('click', listen);
        signal.removeEventListener('abort', revoke);
      }
      const revoke = () => close('revoked');
      const listen = (input: Event) => {
        if (signal.aborted || !inScope()) return revoke();
        if (input.isTrusted && input.target === button && !button.disabled) queued = true;
      };
      const subscription: Subscription = {
        poll() {
          if (closed) return closed;
          if (signal.aborted || !inScope()) {
            revoke();
            return 'revoked';
          }
          if (!queued) return 'empty';
          queued = false;
          return 'click';
        },
        dispose: () => close('disposed'),
      };
      signal.addEventListener('abort', revoke, { once: true });
      button.addEventListener('click', listen);
      active = subscription;
      return subscription;
    },
  };
}
