/** This entry must stay usable without the manager, its UI or any provider. */
export interface Store {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const key = 'loop.layout.v1';
export const reset = 'reset-to-missing';

export function recover(store: Store): string {
  store.setItem(key, reset);
  return 'Layout reset. Reopen the host and acquire a local provider. No permission retained.';
}
