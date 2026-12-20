import { connect, type Ticket } from './client.js';
import type { Head, Operation } from './ledger.js';
import { identify, parseCode, recoveryCode, pendingEdit, refused, submit } from './recovery.js';
import { mount } from './ui.js';
import { MAX_EDITS } from './basin.js';

// Strip the one-use invitation before any asynchronous work. Only a pending
// operation id, request digest and base survive a reload, never a token or the operation body.
const fragment = location.hash.slice(1);
history.replaceState(null, '', '/');
const lifetime = new AbortController();
let timer: ReturnType<typeof setTimeout>;
window.addEventListener(
  'pagehide',
  () => {
    lifetime.abort();
    clearTimeout(timer);
  },
  { once: true },
);
async function boot() {
  const [world, epoch, invitation, checkId, policy, ...extra] = fragment.split('.');
  if (
    extra.length ||
    (policy !== undefined && !['1', '2'].includes(policy)) ||
    (checkId && checkId.length > 144)
  )
    throw Error('Malformed invitation.');
  if (!world || !epoch || !invitation) throw new Error('Open a fresh link from the local owner.');
  const ticket: Ticket = {
    origin: location.origin,
    world,
    generation: Number(epoch),
    rules: policy === '2' ? 2 : 1,
    invitation,
  };
  const session = await connect(ticket, lifetime.signal);
  const kernel = await fetch('/kernel.wgsl', { signal: lifetime.signal }).then((r) => r.text());
  const pending = pendingEdit(sessionStorage, world, session.role);
  if (checkId) {
    const imported = parseCode(checkId, world, session.role),
      local = pending.read();
    if (!local) pending.begin(imported);
    else if (recoveryCode(local, world, session.role) !== checkId)
      throw Error('An earlier edit is pending in this tab. Check each code separately.');
  }
  const recovery = document.querySelector<HTMLElement>('[data-recovery]')!;
  const status = document.querySelector<HTMLElement>('[data-outcome]')!;
  const check = document.querySelector<HTMLButtonElement>('[data-check]')!;
  // A dead owner can take the poll and the acknowledgement down together.
  // Render a transferable, non-authorizing marker before starting the write.
  function outcome() {
    const marker = pending.read();
    recovery.hidden = !marker;
    check.disabled = submitting || lifetime.signal.aborted;
    status.textContent = marker
      ? `${submitting ? 'Submitting' : 'Outcome unknown'}: ${recoveryCode(marker, world, session.role)}`
      : '';
  }
  let current = -1,
    connected = false,
    submitting = false;
  outcome();
  function show(head: Head, override = false) {
    if (head.revision < current || (!override && head.revision === current && connected)) return;
    current = head.revision;
    connected = true;
    view.update({
      ...head,
      role: session.role === 'watch' ? 'observer' : 'editor',
      blocked: !!pending.read() || current >= MAX_EDITS,
    });
  }
  const view = await mount(kernel, world, async (action, base) => {
    if (pending.read() || base !== current) throw new Error('Await the current revision before editing.');
    const id = crypto.randomUUID().replaceAll('-', '');
    const operation: Operation = { id, base, rules: session.initial.rules, action };
    const marker = await identify(operation);
    lifetime.signal.throwIfAborted();
    if (!connected || base !== current) throw Error('Edit cancelled: world changed.');
    pending.begin(marker);
    submitting = true;
    outcome();
    const start = performance.now();
    try {
      const receipt = await submit(session, operation);
      pending.settle(id, receipt);
      const elapsed = (performance.now() - start).toFixed(1);
      document.querySelector('[data-timing]')!.textContent =
        `Last confirmed v${receipt.revision} · tick ${receipt.tickUs} µs · confirmation ${elapsed} ms (includes any lookup)`;
    } catch (e) {
      if (refused(e)) pending.clear(id);
      throw e;
    } finally {
      submitting = false;
      connected = false;
      outcome();
    }
    show(await session.read(), true);
  });
  if (lifetime.signal.aborted) {
    view.close();
    return;
  }
  lifetime.signal.addEventListener('abort', () => view.close(), { once: true });
  async function reconcile() {
    const op = pending.read();
    if (!op || submitting) return;
    outcome();
    const receipt = await session.lookup(op.id);
    if (!receipt || pending.read()?.id !== op.id) return;
    pending.settle(op.id, receipt);
    status.textContent = `Confirmed at revision ${receipt.revision}`;
    recovery.hidden = true;
    show(await session.read(), true);
  }
  check.addEventListener('click', () => void reconcile().catch(outcome));
  show(session.initial);
  async function poll() {
    try {
      show(await session.read());
      if (!submitting && pending.read()) {
        // A receipt lookup may be temporarily unavailable even while snapshots
        // continue. Do not freeze the replica, resend, or enable other edits.
        await reconcile().catch(outcome);
      }
    } catch (e) {
      connected = false;
      const code = e instanceof Error ? e.message : 'Disconnected';
      view.disconnected(`${code}. Use a fresh invitation from the owner.`);
      // Never continue polling a dead endpoint with the old bearer token.
      if (code !== 'E_RATE' && code !== 'E_BUSY') {
        lifetime.abort();
        outcome();
        return;
      }
    }
    if (!lifetime.signal.aborted) timer = setTimeout(poll, connected && !pending.read() ? 100 : 1000);
  }
  void poll();
}
void boot().catch((e) => {
  const output = document.querySelector<HTMLElement>('[data-message]');
  if (output) output.textContent = e instanceof Error ? e.message : 'Could not join.';
});
