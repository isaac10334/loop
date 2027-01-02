import { transport, TransportError } from './iroh';
import type { execution } from './owner';
import { peer } from './peer';
import { endpoint, guideCode, inspection, type Route } from './profile';

type Resource = ReturnType<typeof execution>;
type Link = Awaited<ReturnType<typeof transport>>;
type Client = Awaited<ReturnType<typeof peer>>;
type Session = Awaited<ReturnType<Client['connect']>>;

export class Notice extends Error {}

// Keep each device's control plane local. Only signed build frames cross iroh.
export function controls(binary: string, network: boolean, owner?: Record<Route, Resource>) {
  const role = owner ? 'owner' : 'laptop';
  const saved: Partial<Record<Route, string>> = {};
  let route: Route | undefined;
  type Active = {
    abort: AbortController; link?: Link; code?: string; error?: string; path?: string;
    local?: Client; remote?: string; confirmed?: string; session?: Session; busy?: boolean;
  };
  let active: Active | undefined;
  function state(selected = route) {
    let run: ReturnType<Resource['status']> | undefined;
    try { if (selected && owner) run = owner[selected].status(); }
    catch {
      // An unreadable journal must not block the other route or shutdown.
      run = { status: 'unavailable' };
    }
    const progress = run && 'attempts' in run ? run : undefined;
    return {
      role, network, route: selected, code: active?.code, path: active?.path, error: active?.error,
      id: progress?.id ?? (route && saved[route]), status: run?.status, progress,
    };
  }

  async function reset() {
    const old = active;
    active = undefined;
    if (owner && route) owner[route].disconnect();
    old?.abort.abort();
    await old?.link?.close();
  }

  function remoteCode(code: string, selected: Route) {
    try {
      const remote = guideCode(code, selected);
      if (network === remote.ticket.includes(':')) throw Error();
      return remote;
    } catch {
      throw new Notice('Check the full code and choose the same route on both devices.');
    }
  }

  async function start(selected: Route, code: string) {
    if (active) throw new Notice('Select New pairing first.');
    if (owner && state(selected).status === 'unavailable') throw new Notice('Cannot read this journal. Keep it for review.');
    const pin = owner ? remoteCode(code, selected) : undefined;
    if (!owner && selected === 'relay') endpoint(code);
    route = selected;
    const current: Active = { abort: new AbortController() };
    active = current;
    try {
      const link = await transport(owner ? 'owner' : 'client', binary, network ? selected : 'loopback', {
        signal: current.abort.signal, quiet: true,
        onPath({ selected: path, sent, received }) {
          current.path = (network ? '' : 'Loopback · ') + (path === 'ip' ? 'Direct IP' : 'Relay') +
            ' · ' + sent + ' bytes sent · ' + received + ' received';
        },
      });
      current.link = link;
      if (active !== current) throw new Notice('Pairing cancelled.');
      link.done.then(() => {
        if (active === current && owner) owner[selected].disconnect();
        current.error = link.reason?.message || 'The connection ended. Pair again with fresh codes.';
      });
      if (owner && pin) {
        const resource = owner[selected];
        const grant = await resource.pair(selected, pin.pin);
        if (active !== current) throw new Notice('Pairing cancelled.');
        const existing = resource.status().status !== 'empty';
        current.code = selected + (existing ? '-recover-' : '-') + link.ticket + '|' + grant.pin;
        link.serve(pin.ticket, resource.receive).catch(() => link.close());
      } else {
        if (selected === 'direct') {
          current.local = await peer(selected, wire => link.exchange(wire, current.remote!));
        }
        current.code = selected + '-' + link.ticket + '|' + (current.local?.pin ?? code);
      }
      return state();
    } catch (error) {
      if (active === current) await reset();
      throw error;
    }
  }

  async function command(action: string, args: Record<string, string>) {
    if (action === 'state') {
      // A restarted owner can inspect the selected journal before granting access.
      if (owner && !active) return state(args.route === 'direct' ? 'direct' : 'relay');
      return state();
    }
    if (action === 'reset' || action === 'stop') {
      await reset();
      return state();
    }
    if (action === (owner ? 'pair' : 'start') && (args.route === 'relay' || args.route === 'direct')) {
      return start(args.route, args.code);
    }
    const current = active;
    if (!route || !current?.link) throw new Notice('Start pairing first.');
    if (owner) {
      if (action !== 'revoke') throw new Notice('Unknown desktop action.');
      owner[route].revoke();
      await reset();
      return state();
    }
    if (current.error) throw new Notice(current.error);
    if (current.busy) throw new Notice('Wait for the current request to finish.');
    current.busy = true;
    const selected = route;
    try {
      if (selected === 'relay') {
        if (action === 'wire') {
          const wire = await current.link.exchange(args.wire, args.ticket);
          return { ...state(), wire };
        }
        if (action === 'remember') {
          inspection(args.id);
          saved[selected] = args.id;
          return state();
        }
      } else if (action === 'build' || action === 'inspect') {
        if (action === 'inspect') {
          try { inspection(args.id); } catch { throw new Notice('Check the full run ID.'); }
        }
        if (current.session && args.code && args.code !== current.confirmed) {
          throw new Notice('The desktop code changed. Start a new pairing.');
        }
        if (!current.session) {
          if (action === 'build' && args.code.startsWith('direct-recover-')) throw new Notice('Enter the existing run ID to recover it.');
          const remote = remoteCode(args.code, selected);
          current.remote = remote.ticket;
          current.session = await current.local!.connect(remote.pin);
          current.confirmed = args.code;
        }
        const session = current.session;
        const id = action === 'build' ? await session.submit() : args.id;
        inspection(id);
        if (action === 'build') saved[selected] = id;
        const receipt = await session.inspect(id);
        if (current !== active) throw new Notice('Session changed. Recover using the run ID.');
        saved[selected] = id;
        return { ...state(), receipt };
      }
      throw new Notice('Wrong route. Pair both devices in the same mode.');
    } finally { current.busy = false; }
  }

  let closed = false;
  return {
    async request(action: string, args: Record<string, string>) {
      if (closed) throw new Notice('The app has stopped.');
      if (action === 'stop') closed = true;
      try { return await command(action, args); }
      catch (error) {
        if (error instanceof Notice || error instanceof TransportError) throw error;
        throw new Notice('Request denied. Check the code, run ID and route, then pair again.');
      }
    },
    async close() {
      closed = true;
      await reset();
      if (owner) await Promise.all([owner.relay.close(), owner.direct.close()]);
    },
  };
}
