import { api } from './local';
import { report } from './recovery';
import { guideCode, review, type Route } from './profile';

const el = (id: string) => document.getElementById(id)!;
const show = (id: string, visible: boolean) => { el(id).hidden = !visible; };
const text = (id: string, value: string) => { el(id).textContent = value; };
const remote = el('remote') as HTMLInputElement;
const code = el('code') as HTMLTextAreaElement;
const run = el('id') as HTMLInputElement;
text('review', review);

type State = Awaited<ReturnType<typeof api>>;
let state: State;
let route: Route = 'relay';
let receipt: State['receipt'];
let connected = false;
let pending = false;
let busy = false;
let cancellable = false;
let stopped = false;
let polling = false;
let operation = 0;
let pollUntil = 0;
let editedRun = false;
let connectionNote = '';
let submitted = false;

function failure(message = '') {
  text('error', message);
  show('error', !!message);
}

function controls() {
  show('cancel', busy && !stopped && cancellable);
  const ready = connected || !!remote.value.trim();
  for (const button of document.querySelectorAll('button')) {
    if (button.id === 'cancel') continue;
    button.disabled = busy || stopped ||
      (['pair', 'build', 'inspect'].includes(button.id) && !ready) ||
      (button.id === 'inspect' && !run.value.trim()) ||
      (button.id === 'pair' && state?.route === route && state.status === 'unavailable') ||
      (button.id === 'build' && !!run.value.trim());
  }
  remote.readOnly = busy || connected;
  run.readOnly = busy || connected || state?.role === 'owner';
}

function draw() {
  const owner = state.role === 'owner';
  const paired = !!state.code;
  const name = route === 'relay' ? 'Relay' : 'Direct';
  const active = !stopped && paired;
  const result = receipt;
  const verified = active && !!result && 'answer' in result && result.answer === 42 && result.status === 'succeeded';
  text('device', owner ? 'Desktop' : 'Laptop');
  text('heading', stopped ? 'App stopped' : verified ? 'Build complete' :
    paired ? name + ' build' : owner ? 'Pair your desktop' : 'Build on your desktop');
  text('step', stopped ? 'You can close this tab.' : connectionNote || (
    !paired ? 'Step 1 · Choose the same connection on both devices.' :
    owner ? 'Step 2 · Return this code to the laptop and leave this page open.' :
    connected ? 'Keep the run ID to recover this build after you disconnect.' :
    'Step 2 · Send your code first. Then enter the code you get back.'));
  show('choose', !stopped && !paired);
  for (const key of ['relay', 'direct']) el(key).setAttribute('aria-pressed', String(key === route));
  text('notice', !state.network ? 'Local check only. All traffic stays on this computer.' :
    'Continuing allows a secure WebSocket (WSS) connection to use1-1.relay.n0.iroh.link on TCP 443.' +
    (route === 'direct' ? ' Direct also uses UDP 7842, shares private addresses with the peer and probes temporary network paths through NAT, including the local network.' : ' The browser sends the build through the relay.'));
  show('startRow', !owner);
  show('reset', !stopped && (paired || !el('error').hidden));
  show('stop', !stopped);
  show('share', active && !connected);
  text('shareTitle', owner ? 'Send this code back to the laptop' : 'Send this code to the desktop');
  text('codeLabel', owner ? 'Desktop code' : 'Laptop code');
  if (state.code !== code.value) code.value = state.code ?? '';
  show('work', !stopped && (owner || paired));
  show('receive', owner ? !paired : !connected);
  text('receiveTitle', owner ? 'Confirm the laptop' : 'Confirm the desktop');
  text('remoteLabel', owner ? 'Laptop code' : 'Desktop code');
  show('saved', !owner || (state.route === route && !!state.id));
  show('save', !!run.value.trim());
  show('hint', !owner && !connected && !state.id);
  show('approval', owner ? !paired : !connected);
  show('pair', owner && !paired);
  show('revoke', owner && paired);
  show('warning', owner && paired);
  const recovering = remote.value.trim().startsWith(route + '-recover-');
  show('build', !owner && !connected && !submitted && !recovering && !run.value.trim());
  text('hint', recovering ? 'This desktop already has a run. Paste the saved ID or copy it from the desktop.' :
    'To recover a previous build, paste its run ID. Checking a run never starts a build.');
  show('inspect', !owner);
  text('inspect', connected ? 'Check again' : 'Recover run');
  show('verified', verified);
  if (verified) {
    text('answer', String(result.answer));
    text('proof', result.bytes + ' bytes verified · ' + result.usage + ' accepted build');
    text('digest', 'SHA-256 ' + result.digest);
  }
  const snapshot = owner ? state.progress : receipt;
  const info = snapshot && !stopped && (active || owner) && state.route === route
    ? report(snapshot, route, state.network) : undefined;
  show('recovery', !!info);
  if (info) {
    if (el('outcome').textContent !== info.title) text('outcome', info.title);
    text('advice', info.advice);
    el('recovery').dataset.alert = String(snapshot?.status !== 'succeeded');
    if (el('summary').textContent !== info.summary) {
      text('summary', info.summary);
      text('copyReceipt', 'Copy receipt');
    }
  }
  text('status', !stopped && state.route === route && state.status === 'unavailable'
    ? 'Cannot read this journal. Keep it for review. Check the original route before pairing.'
    : active && state.status === 'empty' ? 'Waiting for the laptop…' : '');
  text('path', stopped ? '' : state.path ?? '');
  controls();
}

async function act(action: string, fields?: Record<string, string>) {
  if (busy || stopped || (action === 'build' && submitted)) return;
  const current = ++operation;
  busy = true;
  cancellable = ['start', 'pair', 'build', 'inspect'].includes(action);
  controls();
  failure();
  text('status', action === 'build' ? 'Sending the approved file…' :
    action === 'start' || action === 'pair' ? 'Preparing a fresh code. This can take up to 35 seconds…' :
    action === 'inspect' ? 'Checking your run…' : 'Working…');
  window.scrollTo(0, 0);
  try {
    if (action === 'build') {
      // A lost submit reply is ambiguous. Only permit inspection on this pairing.
      try { guideCode(fields?.code ?? '', route); }
      catch { throw Error('Check the full code and choose the same route on both devices.'); }
      submitted = true;
    }
    const next = await api(action, fields);
    if (current !== operation) return;
    if (next.error) throw Error(next.error);
    state = next;
    if (action === 'stop') stopped = true;
    connectionNote = action === 'revoke' ? 'Access revoked. Unfinished work was cancelled. Accepted results stay in the journal.' : '';
    if (action === 'reset' || action === 'start' || action === 'revoke') {
      remote.value = run.value = '';
      connected = pending = editedRun = submitted = false;
      receipt = undefined;
      text('copy', 'Copy');
      text('save', 'Copy ID');
    }
    if (action === 'build' || action === 'inspect') {
      if (!pending) pollUntil = Date.now() + 12_000;
      connected = true;
      receipt = next.receipt;
      pending = ['queued', 'running'].includes(receipt?.status ?? next.status ?? '');
    }
    if (next.id) run.value = next.id;
  } catch (error) {
    if (current !== operation) return;
    pending = false;
    receipt = undefined;
    failure((error instanceof Error ? error.message : 'Connection failed.') +
      ' Choose New pairing for fresh codes. Recover the previous run before starting another build.');
  } finally {
    if (current === operation) {
      busy = false;
      draw();
    }
  }
}

async function poll() {
  if (stopped || busy || polling) return;
  if (pending && Date.now() > pollUntil) {
    pending = false;
    failure('No final result yet. Keep the run ID and check the desktop for a lost worker or expired deadline. Do not submit again.');
    return;
  }
  if (pending) return act('inspect', { code: '', id: run.value });
  polling = true;
  const previous = state;
  const selected = route;
  try {
    const next = await api('state', { route });
    if (busy || state !== previous || selected !== route) return;
    state = next;
    if (next.error) {
      receipt = undefined;
      failure(next.error);
    }
    if (state.role === 'owner') run.value = next.id ?? '';
    else if (next.id && !editedRun && (connected || !remote.value.trim())) run.value = next.id;
    draw();
  } catch {
    if (!busy && state === previous) {
      show('recovery', false);
      failure('The local app is unavailable. Check that it is still running.');
    }
  } finally {
    polling = false;
  }
}

async function copy(field: HTMLInputElement | HTMLTextAreaElement, button: string) {
  try {
    await navigator.clipboard.writeText(field.value);
    text(button, 'Copied');
  } catch {
    field.focus();
    field.select();
    text(button, 'Press Ctrl+C');
  }
}
el('cancel').onclick = async () => {
  if (!busy) return;
  ++operation;
  busy = false;
  el('cancel').hidden = true;
  await act('reset');
  if (!stopped && el('error').hidden) {
    connectionNote = 'Connection cancelled. Work may still finish. Pair again on the same route and recover the run before sending anything else.';
    draw();
  }
};
el('copyReceipt').onclick = async () => {
  const summary = el('summary');
  const value = summary.textContent!;
  try {
    await navigator.clipboard.writeText(value);
    if (summary.textContent === value) text('copyReceipt', 'Copied');
  } catch {
    window.getSelection()?.selectAllChildren(summary);
    text('copyReceipt', 'Press Ctrl+C');
  }
};
el('copy').onclick = () => copy(code, 'copy');
el('save').onclick = () => copy(run, 'save');
remote.oninput = () => {
  if (state.role === 'laptop' && !editedRun && !connected) {
    // A new desktop journal cannot recover the previous recipient's job.
    run.value = remote.value.trim().startsWith(route + '-recover-') ? state.id ?? '' : '';
  }
  draw();
};
run.oninput = () => { editedRun = true; draw(); };
for (const key of ['relay', 'direct'] as const) el(key).onclick = () => {
  route = key;
  draw();
  if (state.role === 'owner') void poll();
};
el('start').onclick = () => act('start', { route });
el('pair').onclick = () => act('pair', { route, code: remote.value.trim() });
el('build').onclick = () => act('build', { code: remote.value.trim() });
el('inspect').onclick = () => act('inspect', { code: connected ? '' : remote.value.trim(), id: run.value.trim() });
for (const action of ['reset', 'revoke', 'stop']) el(action).onclick = () => act(action);

try {
  state = await api('state');
  if (state.role === 'laptop') state = await api('reset');
  route = state.route ?? route;
  run.value = state.id ?? '';
  draw();
  setInterval(poll, 2000);
} catch {
  stopped = true;
  controls();
  failure('Could not open the local app. Restart it and open the new page.');
}
