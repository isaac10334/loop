import { createDomSurface } from '@loop-kit/host-browser';
import { h } from '@loop-kit/ui';
import type { SessionView } from './contracts';

const root = document.querySelector<HTMLElement>('#app')!;
const text = (key: string, text: string) => h('text', { key, text });
const detail = (key: string, name: string, value: string) =>
  h('row', { key }, text(`${key}-label`, name), text(`${key}-value`, value));
const expiry = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

type Action = 'start' | 'logout' | 'check';
const actions = {
  start: ['Sign in', 'Opening sign-in…'],
  logout: ['Sign out', 'Signing out…'],
  check: ['Try again', 'Checking session…'],
} as const;

function sessionView(data: SessionView): SessionView {
  if (![data.principal, data.tenant].every(v => typeof v === 'string' && v.trim() && v.length <= 4096) ||
      !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= Date.now()) throw Error('Invalid session');
  return { principal: data.principal, tenant: data.tenant, expiresAt: data.expiresAt };
}

function authorizationUrl(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw Error('Missing sign-in URL');
  const url = value.startsWith('/') ? new URL(value, location.origin) : new URL(value);
  // Only the server's authorization response can initiate provider navigation. Never fetch it.
  const local = url.protocol === 'http:' && (url.origin === location.origin || (url.hostname === '127.0.0.1' && url.port));
  if (url.username || url.password || (url.protocol !== 'https:' && !local)) {
    throw Error('Invalid sign-in URL');
  }
  return url.href;
}

function mount() {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const surface = createDomSurface({ root, signal });
  const changes = 'BroadcastChannel' in window ? new BroadcastChannel('loop-session') : undefined;
  let revision = -1;
  let timer: number | undefined;
  let session: SessionView | undefined;
  let busy = false;
  let changed = false;
  let warning = '';
  if (new URLSearchParams(location.search).get('error') === 'signin') {
    warning = 'Sign-in didn’t finish. Check that you used the invited account or ask your administrator for help.';
    history.replaceState(null, '', '/');
  }

  root.setAttribute('aria-live', 'polite');
  root.setAttribute('aria-atomic', 'true');
  function render(action: Action, message = '') {
    const label = actions[action][busy ? 1 : 0];
    const title = action === 'check' ? (busy ? 'Checking session' : 'Session unavailable')
      : session ? 'You’re signed in' : 'You’re signed out';
    document.title = `${title} · Loop Cloud`;
    void surface.render({ revision: ++revision, root: h('column', { key: 'card' },
      text('brand', 'Loop Cloud'),
      h('column', { key: 'content' },
        text('title', title),
        session ? h('column', { key: 'details' },
          detail('principal', 'Account', session.principal),
          detail('tenant', 'Organization', session.tenant),
          detail('expires', 'Expires', expiry.format(session.expiresAt)))
          : action === 'start' && text('instructions', 'Use the account your organization invited to Loop Cloud.'),
        (message || warning) ? text('warning', message || warning) : null,
        h('button', { key: action, label, text: label, loading: busy }),
      ),
    ) });
    // The semantic vocabulary has no heading node. The browser host supplies its level.
    const heading = root.querySelector('[data-loop-key="title"]')!;
    heading.setAttribute('role', 'heading');
    heading.setAttribute('aria-level', '1');
  }

  async function run(action: Action) {
    if (busy || signal.aborted) return;
    busy = true;
    window.clearTimeout(timer);
    const restoreFocus = root.contains(document.activeElement);
    const previous = session;
    if (action === 'check') session = undefined;
    else warning = '';
    render(action);
    try {
      const response = await fetch(action === 'check' ? '/api/session' : `/auth/${action}`, {
        mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        ...(action !== 'check' && { method: 'POST', headers: { 'X-Loop-Action': action } }),
      });
      if (signal.aborted) return;
      if (action === 'check') {
        if (response.status === 200) {
          session = sessionView(await response.json());
          if (signal.aborted) return;
          // A callback opens a fresh page. Notify peers once; they must read their own session.
          if (revision === 0) changes?.postMessage('changed');
          else if (!previous) warning = '';
          timer = window.setTimeout(refresh, Math.min(session.expiresAt - Date.now(), 2_147_483_647));
        } else if (response.status !== 401) throw Error('Session unavailable');
        else if (previous) warning = 'Your session ended. Sign in again to continue.';
      } else if (action === 'start') {
        if (response.status !== 200) throw Error('Sign-in unavailable');
        const url = authorizationUrl((await response.json()).url);
        if (signal.aborted) return;
        location.assign(url);
        // A cancelled navigation leaves this document alive with the button disabled.
        timer = window.setTimeout(() => {
          busy = false;
          refresh();
        }, 15_000);
        return;
      } else {
        if (response.status !== 204 && response.status !== 502) throw Error('Sign-out unconfirmed');
        session = undefined;
        if (response.status === 502) {
          warning = 'You signed out of Loop Cloud, but your identity provider may still be signed in. Sign out there too before leaving a shared device.';
        }
        changes?.postMessage('changed');
      }
      busy = false;
      render(session ? 'logout' : 'start');
    } catch {
      if (signal.aborted) return;
      busy = false;
      session = undefined;
      if (action === 'start') render('start', 'We couldn’t open sign-in. Check your connection and try again.');
      else render('check', action === 'logout'
        ? 'We couldn’t confirm sign-out. Try again to check your session before leaving this device.'
        : 'We couldn’t check your session. Check your connection and try again.');
    }
    if (restoreFocus && document.activeElement === document.body) root.querySelector('button')?.focus();
    if (changed) refresh();
  }

  function refresh() {
    if (busy) return;
    changed = false;
    void run('check');
  }
  window.addEventListener('focus', refresh, { signal });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); }, { signal });
  changes?.addEventListener('message', () => {
    changed = true;
    refresh();
  }, { signal });
  window.addEventListener('pagehide', () => {
    lifetime.abort();
    window.clearTimeout(timer);
    changes?.close();
  }, { once: true });
  refresh();
  void (async () => {
    for (;;) {
      const event = await surface.nextEvent();
      if (!event) return;
      if (event.revision !== revision || event.type !== 'activate') continue;
      if (event.key === 'check' || event.key === 'start' || event.key === 'logout') void run(event.key);
    }
  })();
}

mount();
window.addEventListener('pageshow', event => { if (event.persisted) mount(); });
