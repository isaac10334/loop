import { spawn } from 'node:child_process';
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

export async function transport(role: 'owner' | 'client', path: string, route: Mode) {
  const child = spawn(resolve(path), [role, route], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  child.stdin.on('error', () => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const done = new Promise<void>(finish => {
    child.once('error', () => finish());
    child.once('exit', () => finish());
  });
  const stop = () => { child.kill(); };
  process.once('exit', stop);
  const lifetime = setTimeout(stop, 300_000);
  async function close() {
    clearTimeout(lifetime);
    process.off('exit', stop);
    stop();
    await done;
  }
  async function read() {
    const next = await lines.next();
    if (next.done || Buffer.byteLength(next.value) > 65536) throw Error('Paired build link lost');
    return next.value;
  }
  function write(line: string) {
    if (/[\r\n]/.test(line) || Buffer.byteLength(line) > 65536) throw Error('Bad frame');
    child.stdin.write(line + '\n');
  }
  function validate(ticket: string) {
    const format = route === 'loopback' ? /^[a-f0-9]{64}:[1-9]\d{0,4}$/ : /^[a-f0-9]{64}$/;
    if (typeof ticket !== 'string' || !format.test(ticket)) throw Error('Invalid transport pin');
  }
  try {
    await new Promise<void>((ready, reject) => {
      child.once('spawn', ready);
      child.once('error', reject);
    });
    const { ticket } = JSON.parse(await read());
    validate(ticket);
    let remote: string | undefined;
    function pair(pin: string) {
      validate(pin);
      if (remote === pin) return;
      if (remote || pin === ticket) throw Error('Wrong peer');
      remote = pin;
      write(pin);
    }
    let busy = false;
    return {
      ticket: ticket as string, done, close,
      async exchange(wire: string, pin: string) {
        if (role !== 'client' || busy) throw Error('Unavailable');
        pair(pin);
        busy = true;
        write(wire);
        const response = await read();
        busy = false;
        return response;
      },
      async serve(pin: string, receive: (wire: string) => Promise<string>) {
        if (role !== 'owner' || remote) throw Error('Unavailable');
        pair(pin);
        while (true) {
          const request = await read();
          try { write(await receive(request)); }
          catch {
            // Invalid as a signed reply. The owner transport closes the
            // connection without sending any application bytes.
            write('denied');
            await done;
            throw Error('Denied');
          }
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
