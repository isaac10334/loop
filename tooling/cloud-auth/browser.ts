import { createDomSurface } from '@loop-kit/host-browser';
import { h } from '@loop-kit/ui';
import { mountAppearance } from '../../site/appearance/panel';
import { retryId, type DeskView } from './contracts';
import { createDesk, decorate, text, type DeskAction } from './desk-ui';
import { registryBody, transferRelease } from './registry-ui';
import { createRetry } from './retry-ui';

const root = document.querySelector<HTMLElement>('#app')!;
const detail = (key: string, name: string, value: string) =>
  h('row', { key }, text(`${key}-label`, name), text(`${key}-value`, value));
const expiry = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const saved = {
  organization: 'Organization created.', project: 'Project created.', invite: 'Viewer added.',
  remove: 'Member removed.', role: 'Role updated.',
};

type Action = 'start' | 'logout' | 'check' | 'desk';

function deskView(data: DeskView): DeskView {
  if (![data.principal, data.tenant, data.context].every(v => typeof v === 'string' && v.trim() && v.length <= 4096) ||
      !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= Date.now() || !Array.isArray(data.organizations) ||
      data.organizations.some(org => !['owner', 'editor', 'viewer'].includes(org.role) || !org.id ||
        !Number.isSafeInteger(org.version) || !Array.isArray(org.projects) || !Array.isArray(org.members))) {
    throw Error('Invalid desk');
  }
  return data;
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
  let session: DeskView | undefined;
  let pending: Action | undefined;
  let request: AbortController | undefined;
  let warning = '';
  let status = '';
  const desk = createDesk(root, () => render(), command => void run('desk', command));
  const retryFork = createRetry(root, () => render(), id => {
    const target = session?.registry;
    const org = session?.organizations.find(o => o.id === target?.orgId);
    if (target && org && target.retries?.some(f => f.id === id)) {
      void run('desk', { action: 'registry', orgId: org.id, projectId: target.projectId,
        version: org.version, command: { action: 'retry', id } });
    }
  });
  if (new URLSearchParams(location.search).get('error') === 'signin') {
    warning = 'Sign-in didn’t finish. Check that you used the invited account or ask your administrator for help.';
    history.replaceState(null, '', '/');
  }

  let recovery = false;
  function render(retry = false) {
    recovery = retry;
    const checking = pending === 'check';
    const title = checking ? 'Checking session' : retry ? 'Session unavailable'
      : pending === 'logout' ? 'Signing out' : session ? 'You’re signed in' : 'You’re signed out';
    const key = checking || retry ? 'check' : session || pending === 'logout' ? 'logout' : 'start';
    const label = key === 'check' ? checking ? 'Checking session…' : 'Try again'
      : key === 'logout' ? pending === 'logout' ? 'Signing out…' : 'Sign out'
      : pending === 'start' ? 'Opening sign-in…' : 'Sign in';
    document.title = `${title} · Loop Cloud`;
    root.classList.toggle('signed-in', !!session);
    root.setAttribute('aria-live', session ? 'off' : 'polite');
    void surface.render({ revision: ++revision, root: h('column', { key: 'card' },
      h('column', { key: 'content' },
        h('row', { key: 'toolbar' }, text('title', title),
          session && h('button', { key: 'refresh', label: 'Refresh', text: 'Refresh', disabled: !!pending }),
          h('button', { key, label, text: label, loading: pending === key })),
        session ? h('row', { key: 'details' },
          detail('principal', 'Your account ID', session.principal),
          detail('tenant', 'Account group (tenant)', session.tenant),
          detail('expires', 'Session expires', expiry.format(session.expiresAt)))
          : key === 'start' && text('instructions', 'Use your invited account to create a project or join your team. Signing in leaves your local files on your device.'),
        !!warning && text('warning', warning),
        session && text('status', pending === 'desk' ? 'Working…' : status),
        session && retryFork.render(session, !!pending),
        session && desk.render(session, !!pending),
      ),
    ) });
    decorate(root);
    desk.registry.decorate(!!pending);
    root.querySelector('[data-loop-key="status"]')?.setAttribute('role', 'status');
    root.querySelector('[data-loop-key="warning"]')?.setAttribute('role', 'alert');
  }

  function clear() {
    session = undefined;
    desk.reset();
    window.clearTimeout(timer);
  }

  async function run(action: Action, command?: DeskAction) {
    if (signal.aborted || (pending && !(pending === 'desk' && action === 'logout'))) return;
    const previous = session;
    let savedTarget: string | void = undefined;
    let registryOutcome: number | undefined;
    if (command && (!previous || previous.expiresAt <= Date.now())) return refresh();
    request?.abort();
    const current = request = new AbortController();
    const active = () => !signal.aborted && !current.signal.aborted;
    const focused = root.contains(document.activeElement) && (document.activeElement as HTMLElement).dataset.loopKey;
    pending = action;
    status = '';
    if (action === 'check') {
      session = undefined;
      window.clearTimeout(timer);
    } else if (action !== 'desk') clear();
    if (action !== 'check' || previous || recovery) warning = '';
    render();
    try {
      const pair = command?.action === 'preview' || command?.action === 'approve' ? command : undefined;
      const registry = command?.action === 'registry';
      const path = registry ? '/api/registry' : pair ? `/api/cli/${pair.action}` : action === 'check' || command ? '/api/desk' : `/auth/${action}`;
      const body = registry ? await registryBody(command) : pair ? { ...pair, action: undefined } : command;
      if (!active()) return;
      const send = (payload: unknown) => fetch(path, {
        mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.any([signal, current.signal, AbortSignal.timeout(15_000)]),
        ...(action !== 'check' && { method: 'POST', headers: { 'X-Loop-Action': action,
          ...(action === 'start' && location.hash.startsWith('#retry=') && retryId.test(location.hash.slice(7)) && { 'X-Loop-Review': location.hash.slice(7) }),
        } }),
        ...(command && { body: JSON.stringify(payload), headers: {
          'X-Loop-Action': 'desk', 'X-Loop-Context': previous!.context, 'Content-Type': 'application/json',
        } }),
      });
      const response = registry && command.command.action === 'upload'
        ? await transferRelease(body as Awaited<ReturnType<typeof registryBody>>, send)
        : await send(body);
      if (!active()) return;
      if (action === 'check' || command) {
        if (registry) {
          if (response.status === 200) {
            const data = await response.json();
            if (!active()) return;
            desk.registry.complete(command, data);
          } else if (response.status === 401 || response.status === 403) {
            clear();
            warning = response.status === 401 ? 'Your session ended. Sign in again to continue.'
              : 'Registry access denied. Check your project access and any CLI code before trying again.';
            pending = undefined;
            return refresh();
          } else desk.registry.fail(command, response.status);
          registryOutcome = response.status;
          if (command.command.action === 'retry') {
            history.replaceState(null, '', '/');
            status = response.ok ? 'Fork created. Check the release in the Registry.'
              : response.status === 409 ? 'Retry unavailable or version already taken. Refresh releases and compare pins.'
              : 'Fork unconfirmed. Refresh releases before trying again.';
          }
          // The server alone decides which failures are retryable. Refresh the personal
          // activity and current binding without discarding the Registry result or drafts.
          const snapshot = await fetch('/api/desk', { mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
            cache: 'no-store', signal: AbortSignal.any([signal, current.signal, AbortSignal.timeout(15_000)]) });
          if (!active()) return;
          if (!snapshot.ok) throw Error('Desk refresh failed');
          const next = deskView(await snapshot.json());
          if (!active()) return;
          if (next.context !== previous!.context) {
            clear();
            pending = undefined;
            return refresh();
          }
          desk.reconcile(previous, next);
          session = next;
        } else if (command?.action === 'preview' || command?.action === 'approve') {
          if (command.action === 'preview' && response.status === 200) {
            const { repo, revision } = await response.json();
            if (!active()) return;
            desk.review({ ...command, repo, revision });
            status = 'Check the repository and commit against your terminal.';
          } else if (command.action === 'approve' && response.status === 204) {
            desk.review();
            status = 'CLI approved. Check your terminal for the import result.';
          } else {
            clear();
            warning = 'Pairing unavailable. Check the code and project access, or start again in your terminal.';
            pending = undefined;
            return refresh();
          }
        } else if (response.status === 200) {
          const data = await response.json();
          if (!active()) return;
          session = deskView(data);
          savedTarget = desk.reconcile(previous, session, command);
          if (command) status = saved[command.action];
          // A callback opens a fresh page. Notify peers once; they must read their own session.
          if (revision === 0) changes?.postMessage('changed');
          window.clearTimeout(timer);
          timer = window.setTimeout(invalidate, Math.min(session.expiresAt - Date.now(), 2_147_483_647));
        } else if (response.status === 401) {
          clear();
          if (previous) warning = 'Your session ended. Sign in again to continue.';
        } else if (command && response.status === 400) {
          warning = command.action === 'invite' ? 'Check the exact account ID and try again.' : 'Check the name. Use 1 to 64 characters.';
        } else if (command && (response.status === 403 || response.status === 409)) {
          clear();
          warning = response.status === 403
            ? command.action === 'invite'
              ? 'Access denied. Check your permissions, the account ID and the account group before trying again.'
              : 'Access denied. Check your permissions and review the refreshed list before trying again.'
            : 'This change conflicts with current data. Review the refreshed list before trying again.';
          pending = undefined;
          return refresh();
        } else throw Error('Desk unavailable');
      } else if (action === 'start') {
        if (response.status !== 200) throw Error('Sign-in unavailable');
        const url = authorizationUrl((await response.json()).url);
        if (!active()) return;
        location.assign(url);
        // A cancelled navigation leaves this document alive with the button disabled.
        timer = window.setTimeout(() => { pending = undefined; refresh(); }, 15_000);
        return;
      } else {
        if (response.status !== 204 && response.status !== 502) throw Error('Sign-out unconfirmed');
        if (response.status === 502) {
          warning = 'You signed out of Loop Cloud, but your identity provider may still be signed in. Sign out there too before leaving a shared device.';
        }
        changes?.postMessage('changed');
      }
      pending = undefined;
      render();
    } catch {
      if (!active()) return;
      pending = undefined;
      if (command?.action === 'registry' && (registryOutcome !== undefined || command.command.action === 'retry')) {
        clear();
        warning = registryOutcome === 200
          ? 'The Registry request succeeded, but the desk could not refresh. Reload before making another change.'
          : 'Could not confirm the latest desk state. Reload and compare release pins before retrying.';
        render(true);
        root.querySelector<HTMLButtonElement>('[data-loop-key="check"]')?.focus();
        return;
      }
      if (command?.action === 'registry') {
        desk.registry.fail(command, 0);
        render();
        return desk.registry.focus();
      }
      clear();
      warning = action === 'start' ? 'We couldn’t open sign-in. Check your connection and try again.'
        : action === 'logout' ? 'We couldn’t confirm sign-out. Try again to check your session before leaving this device.'
        : command ? 'We couldn’t confirm this change. Try again to reload your projects and members before making another change.'
        : 'We couldn’t check your session. Check your connection and try again.';
      render(action !== 'start');
    }
    if (command?.action === 'registry') {
      if (command.command.action === 'retry') {
        const result = root.querySelector<HTMLElement>('[data-loop-key="status"]');
        if (result) { result.tabIndex = -1; result.focus(); }
      } else desk.registry.focus();
    } else if (action === 'check' && session && !previous) {
      retryFork.focus();
    } else if (command?.action === 'preview' || command?.action === 'approve') {
      root.querySelector<HTMLElement>('[data-loop-key="pair-cancel"], [data-loop-key="pair-code"]')?.focus();
    } else if (savedTarget && document.activeElement === document.body) {
      const target = root.querySelector<HTMLElement>(`[data-loop-key="${CSS.escape(savedTarget)}"]`);
      if (target && !(target instanceof HTMLInputElement)) target.tabIndex = -1;
      target?.focus();
      target?.scrollIntoView({ block: 'nearest' });
    } else if (focused && document.activeElement === document.body) {
      (root.querySelector<HTMLElement>(`[data-loop-key="${focused}"]`) ?? root.querySelector('button'))?.focus();
    }
  }

  function refresh() { void run('check'); }
  // Expiry and peer sign-out supersede an in-flight write, including response parsing.
  function invalidate() {
    if (pending === 'start' || pending === 'logout') return;
    pending = undefined;
    refresh();
  }
  window.addEventListener('hashchange', () => {
    if (session && !pending) { render(); retryFork.focus(); }
  }, { signal });
  window.addEventListener('focus', refresh, { signal });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); }, { signal });
  changes?.addEventListener('message', invalidate, { signal });
  root.addEventListener('input', event => {
    if (session && event.target instanceof HTMLInputElement) desk.remember(event.target);
  }, { signal });
  root.addEventListener('keydown', event => {
    const target = event.target;
    if (event.isComposing || !(target instanceof HTMLElement)) return;
    if (event.key === 'Escape' && target.closest('[data-loop-key="retry"]')) {
      root.querySelector<HTMLButtonElement>('[data-loop-key="retry-cancel"]')?.click();
    }
    if (event.key === 'Escape' && target.closest('[data-loop-key="registry"]')) {
      root.querySelector<HTMLButtonElement>('[data-loop-key="registry-cancel"]')?.click();
    }
    if (event.key === 'Enter' && target instanceof HTMLInputElement && target.type !== 'file') {
      event.preventDefault();
      if (target.dataset.loopKey?.startsWith('registry-')) {
        const key = target.dataset.loopKey === 'registry-code' ? 'registry-preview' : 'registry-submit';
        root.querySelector<HTMLButtonElement>(`[data-loop-key="${key}"]`)?.click();
      } else target.parentElement?.querySelector('button')?.click();
    }
  }, { signal });
  window.addEventListener('pagehide', () => {
    lifetime.abort();
    clear();
    changes?.close();
  }, { once: true });
  refresh();
  void (async () => {
    for (;;) {
      const event = await surface.nextEvent();
      if (!event) return;
      if (event.revision !== revision || event.type !== 'activate') continue;
      if (event.key === 'check' || event.key === 'start' || event.key === 'logout') void run(event.key);
      else if (event.key === 'refresh') refresh();
      else if (session && !pending && !retryFork.activate(event.key)) desk.activate(event.key);
    }
  })();

  // Appearance stays local to this browser, outside session data and desk actions.
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const setTheme = () => { document.documentElement.dataset.theme = dark.matches ? 'dark' : 'light'; };
  setTheme();
  dark.addEventListener('change', setTheme, { signal });
  const disposeAppearance = mountAppearance(document.querySelector<HTMLElement>('#appearance')!);
  signal.addEventListener('abort', disposeAppearance, { once: true });
}

mount();
window.addEventListener('pageshow', event => { if (event.persisted) mount(); });
