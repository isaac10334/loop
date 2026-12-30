import childProcess from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';

export const modes = ['loopback', 'relay', 'direct'] as const;
export type Mode = typeof modes[number];

export function mode(arg: string): Mode {
  if (arg === 'loopback') return arg;
  if (arg === 'approved-relay') return 'relay';
  if (arg === 'approved-direct') return 'direct';
  throw Error('Choose loopback or an explicitly approved route');
}

export class TransportError extends Error {}

type Receipt = { route: string; selected: string; sent: number; received: number };
export type TransportOptions = {
  signal?: AbortSignal;
  startupMs?: number;
  exchangeMs?: number;
  lifetimeMs?: number;
  onPath?: (receipt: Receipt) => void;
  quiet?: boolean;
};

function pin(ticket: unknown, route: Mode): ticket is string {
  if (typeof ticket !== 'string') return false;
  return route === 'loopback'
    ? /^[a-f0-9]{64}:[1-9]\d{0,4}$/.test(ticket) && Number(ticket.split(':')[1]) <= 65535
    : /^[a-f0-9]{64}$/.test(ticket);
}

function start(path: string, role: string, route: Mode) {
  try {
    return childProcess.spawn(resolve(path), [role, route], { windowsHide: true });
  } catch {
    throw new TransportError('Could not start the paired build helper. Check the local files.');
  }
}

export async function transport(role: 'owner' | 'client', path: string, route: Mode, options: TransportOptions = {}) {
  const cancelled = new TransportError('Pairing cancelled.');
  if (options.signal?.aborted) throw cancelled;
  const startedAt = performance.now();
  const child = start(path, role, route);
  const spawned = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<never>();
  // Expiry or cancellation may happen between calls, while no one is reading.
  interrupted.promise.catch(() => {});
  const done = closed.promise;
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const diagnostics = createInterface({ input: child.stderr });
  let reason: TransportError | undefined;
  let ready = false;
  let reaped = false;
  const abort = () => stop(cancelled);
  const kill = () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  const lifetime = setTimeout(() => stop(new TransportError('Pairing expired. Pair again with new codes.')),
    options.lifetimeMs ?? 300_000);

  function stop(error: TransportError) {
    if (reason) return;
    reason = error;
    clearTimeout(lifetime);
    process.off('exit', kill);
    options.signal?.removeEventListener('abort', abort);
    interrupted.reject(error);
    if (child.pid) kill();
    else finish();
  }

  async function close() {
    stop(new TransportError('Pairing closed.'));
    await done;
  }

  function disconnected() {
    stop(new TransportError(ready
      ? 'The paired device disconnected. Pair again and inspect the existing run.'
      : 'The helper stopped before returning a pairing code. Check the selected route.'));
  }

  child.once('spawn', () => { if (reason) kill(); else spawned.resolve(); });
  // Bun on Windows can leave redirected pipes open after the process exits.
  // Reap on exit as well as close and release our own pipe handles explicitly.
  function finish() {
    if (reaped) return;
    reaped = true;
    disconnected();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    closed.resolve();
  }
  child.once('error', () => {
    if (ready) disconnected();
    else stop(new TransportError('Could not start the paired build helper. Check the local files.'));
  });
  child.once('exit', finish);
  child.once('close', finish);
  child.stdin.on('error', disconnected);
  child.stdout.on('error', disconnected);
  diagnostics.on('error', disconnected);
  process.once('exit', kill);
  options.signal?.addEventListener('abort', abort, { once: true });
  diagnostics.on('line', line => {
    if (!options.quiet) process.stderr.write(line + '\n');
    if (reason || !options.onPath || line.length > 1024) return;
    try {
      const { route: observed, selected, sent, received, exchange } = JSON.parse(line);
      if (observed === route && selected === (route === 'relay' ? 'relay' : 'ip')
        && Number.isSafeInteger(exchange) && exchange > 0 && exchange <= 128
        && Number.isSafeInteger(sent) && sent > 0 && Number.isSafeInteger(received) && received > 0) {
        options.onPath({ route, selected, sent, received });
      }
    } catch { /* Diagnostics never grant authority or interrupt a job. */ }
  });

  async function bounded<T>(work: Promise<T>, ms: number, message: string) {
    const timer = setTimeout(() => stop(new TransportError(message)), ms);
    try { return await Promise.race([work, interrupted.promise]); }
    finally { clearTimeout(timer); }
  }

  async function read() {
    const next = await lines.next();
    if (next.done) disconnected();
    if (reason) throw reason;
    if (typeof next.value !== 'string' || Buffer.byteLength(next.value) > 65536) {
      throw new TransportError('Invalid response from the paired build helper.');
    }
    return next.value;
  }
  function write(line: string) {
    if (reason) throw reason;
    if (/[\r\n]/.test(line) || Buffer.byteLength(line) > 65536) throw new TransportError('Invalid build request.');
    child.stdin.write(line + '\n');
  }
  try {
    const startup = (options.startupMs ?? 35_000) - (performance.now() - startedAt);
    const startMessage = 'The paired build helper timed out starting. Check the selected route and try again.';
    if (startup <= 0) throw new TransportError(startMessage);
    const line = await bounded(spawned.promise.then(read), startup, startMessage);
    let ticket: unknown;
    try { ticket = JSON.parse(line)?.ticket; } catch { /* Invalid ticket below. */ }
    if (!pin(ticket, route)) throw new TransportError('The paired build helper returned an invalid pairing code.');
    ready = true;
    let remote: string | undefined;
    function pair(code: string) {
      if (reason) throw reason;
      if (!pin(code, route)) throw new TransportError('Invalid pairing code. Check the selected route.');
      if (remote === code) return;
      if (remote || code === ticket) throw new TransportError('Wrong peer. Check both pairing codes.');
      remote = code;
      write(code);
    }
    let busy = false;
    return {
      ticket, done, close,
      get reason() { return reason; },
      async exchange(wire: string, code: string) {
        if (role !== 'client' || busy) throw new TransportError('The pairing is busy or unavailable.');
        const first = !remote;
        pair(code);
        busy = true;
        try {
          write(wire);
          return await bounded(read(), options.exchangeMs ?? (first ? 65_000 : 8_000), first
            ? 'Pairing timed out. Check the route and both codes, then pair again.'
            : 'The desktop did not reply in time. Pair again and inspect the existing run.');
        } catch (error) {
          stop(error instanceof TransportError ? error : new TransportError('The paired build link failed.'));
          await done;
          throw reason;
        } finally { busy = false; }
      },
      async serve(code: string, receive: (wire: string) => Promise<string>) {
        if (role !== 'owner' || remote) throw new TransportError('The pairing is busy or unavailable.');
        pair(code);
        try {
          while (true) {
            const request = await Promise.race([read(), interrupted.promise]);
            write(await Promise.race([receive(request), interrupted.promise]));
          }
        } catch {
          // Reject with a fixed invalid reply so Rust closes QUIC promptly.
          // A stalled helper must not hold the controller open after denial.
          if (!reason) {
            const denied = new TransportError('Build request denied.');
            try {
              write('denied');
              await bounded(done, 1000, denied.message);
            } finally { stop(denied); }
            throw denied;
          }
          await done;
          throw reason;
        }
      },
    };
  } catch (error) {
    stop(error instanceof TransportError ? error : new TransportError('The paired build helper failed to start.'));
    await done;
    throw reason;
  }
}
