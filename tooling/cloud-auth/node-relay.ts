// Disposable loopback transport for public fixture data only. The relay sees
// every payload. A verified request identifies a peer, never a service grant.
export type Identity = { id: number[]; privateKey: CryptoKey };
type Exchange = (wire: string) => Promise<string>;
const used = new WeakSet<CryptoKey>();
const utf8 = new TextEncoder();

export async function identity(): Promise<Identity> {
  const { publicKey, privateKey } = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  const id = [...new Uint8Array(await crypto.subtle.exportKey('raw', publicKey))];
  Object.freeze(id);
  return Object.freeze({ id, privateKey });
}

function pin(id: number[]) {
  if (!Array.isArray(id) || id.length !== 32 ||
      !Array.from(id).every(n => Number.isInteger(n) && n >= 0 && n <= 255)) throw Error('Invalid endpoint');
  return btoa(String.fromCharCode(...id));
}

function bounded(text: string, limit: number) {
  if (typeof text !== 'string' || text.length > limit || utf8.encode(text).length > limit) throw Error('Invalid relay data');
}

// The ordered pair of fresh, one-use keys is the session identifier. On
// disconnect discard both endpoints. Reconnect requires new pins and consent.
async function session(local: Identity, remote: number[]) {
  const own = pin(local.id);
  const peer = pin(remote);
  const key = local.privateKey;
  if (own === peer || used.has(key)) throw Error('Fresh endpoints required');
  used.add(key);
  const verifyKey = await crypto.subtle.importKey('raw', Uint8Array.from(remote), 'Ed25519', false, ['verify']);
  let sequence = 0;
  let busy = false;
  function message(from: string, to: string, payload: string, request: string | null) {
    bounded(payload, 8192);
    return utf8.encode(JSON.stringify(['loop:node/relay-v1', from, to, sequence, request, payload]));
  }
  async function sign(payload: string, request: string | null) {
    const bytes = await crypto.subtle.sign('Ed25519', key, message(own, peer, payload, request));
    const signature = btoa(String.fromCharCode(...new Uint8Array(bytes)));
    return { wire: JSON.stringify([sequence, payload, signature]), signature };
  }
  async function verify(wire: string, request: string | null) {
    bounded(wire, 65536);
    const frame = JSON.parse(wire);
    if (!Array.isArray(frame) || frame.length !== 3 || frame[0] !== sequence ||
        typeof frame[2] !== 'string' || frame[2].length !== 88) throw Error('Invalid relay frame');
    const [, payload, signature] = frame;
    const bytes = Uint8Array.from(atob(signature), c => c.charCodeAt(0));
    if (!await crypto.subtle.verify('Ed25519', verifyKey, bytes, message(peer, own, payload, request))) {
      throw Error('Invalid relay signature');
    }
    return { payload: payload as string, signature: signature as string };
  }
  // One outstanding call. A lost reply might follow dispatch, so any failure
  // terminates this session instead of accepting a retry or guessing a sequence.
  function serial(run: Exchange): Exchange {
    return async wire => {
      if (busy || sequence >= Number.MAX_SAFE_INTEGER) throw Error('Relay session unavailable');
      busy = true;
      const reply = await run(wire);
      sequence++;
      busy = false;
      return reply;
    };
  }
  return { sign, verify, serial };
}

export async function client(local: Identity, owner: number[], exchange?: Exchange): Promise<Exchange> {
  if (!exchange) return async () => { throw Error('Relay unavailable'); };
  const { sign, verify, serial } = await session(local, owner);
  return serial(async payload => {
    const request = await sign(payload, null);
    return (await verify(await exchange(request.wire), request.signature)).payload;
  });
}

export async function server(local: Identity, peer: number[], dispatch: Exchange): Promise<Exchange> {
  const { sign, verify, serial } = await session(local, peer);
  return serial(async wire => {
    const request = await verify(wire, null);
    return (await sign(await dispatch(request.payload), request.signature)).wire;
  });
}
