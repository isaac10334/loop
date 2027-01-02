import type { Builder } from './worker';
import { peer } from './peer';
import { guideCode, inspection, type Route } from './profile';

type Client = Awaited<ReturnType<typeof peer>>;
type Session = Awaited<ReturnType<Client['connect']>>;
type State = {
  progress?: ReturnType<Builder['progress']>; id?: string; status?: string;
  role: 'owner' | 'laptop'; network: boolean; route?: Route;
  code?: string; error?: string; path?: string;
  receipt?: Awaited<ReturnType<Session['inspect']>>;
};

// The random local capability stays in the fragment, never in a request URL.
const key = location.hash.slice(1);
async function send(action: string, fields: Record<string, string> = {}) {
  let response;
  try {
    response = await fetch('/control', {
      method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: { 'X-Local-Control': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, fields }),
      signal: AbortSignal.timeout(action === 'state' ? 4000 : 72000),
    });
  } catch {
    throw Error('The local app stopped responding. Reopen it from the launcher.');
  }
  if (response.status === 403) throw Error('Open the original local page from the launcher.');
  const result = await response.json() as State & { wire?: string };
  if (!response.ok) throw Error(result.error || 'Connection failed. Pair again.');
  return result;
}

let local: Client | undefined;
let session: Session | undefined;
let ticket = '';
let saved: string | undefined;
let confirmed = '';
let generation = 0;

// Relay signing and artifact verification belong to this browser tab. Direct
// requests are signed and verified by the local native client instead.
export async function api(action: string, fields: Record<string, string> = {}): Promise<State> {
  if (['start', 'reset', 'stop'].includes(action)) {
    ++generation;
    local = session = saved = undefined;
    ticket = confirmed = '';
  }
  const current = generation;
  function valid<T>(value: T) {
    if (generation !== current) throw Error('This pairing ended.');
    return value;
  }
  if (action === 'start' && fields.route === 'relay') {
    local = valid(await peer('relay', async wire => (await send('wire', valid({ wire, ticket }))).wire!));
    const state = await send(action, { route: 'relay', code: local.pin });
    saved = valid(state.id);
    return state;
  }
  if (!local || (action !== 'build' && action !== 'inspect')) return send(action, fields);
  if (action === 'inspect') inspection(fields.id);
  if (session && fields.code && fields.code !== confirmed) throw Error('Desktop code changed. Start a new pairing.');
  if (!session) {
    if (action === 'build' && fields.code.startsWith('relay-recover-')) throw Error('Enter the existing run ID to recover it.');
    const remote = guideCode(fields.code, 'relay');
    ticket = remote.ticket;
    session = valid(await local.connect(remote.pin));
    confirmed = fields.code;
  }
  if (action === 'build') {
    saved = valid(await session.submit());
    await send('remember', { id: saved });
  }
  const id = action === 'build' ? saved! : fields.id;
  const receipt = await session.inspect(id);
  saved = valid(id);
  return { ...await send('remember', { id }), receipt };
}
