import type { Host } from './binding';

// The same consumer runs in Chrome and in a native process without a DOM.
export function subscribe(host: Host) {
  return host.subscribe('run', 'click', 'default');
}
