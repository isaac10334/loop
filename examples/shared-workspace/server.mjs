import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { Writer, seed } from './writer.mjs';

const assets = new Map(['desk.html', 'desk.mjs', 'client.mjs'].map(name => [
  name === 'desk.html' ? '/' : '/' + name, readFileSync(new URL(name, import.meta.url))
]));
const key = () => randomBytes(32).toString('hex');
const reject = (message = 'refused') => { throw new Error(message); };
const limit = 32 * 1024;

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) reject();
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

// One trusted process exclusively owns this example store. Never attach an
// arbitrary project or hand the database, command line or file paths to peers.
export async function serve({ binary, store, ttl = 30_000, onResponse }) {
  const writer = new Writer(binary, store, 'label');
  const { epoch } = writer.read();
  const session = key();
  const tokens = { alice: key(), bob: key() };
  const members = new Map(Object.entries(tokens));
  const presence = new Map();
  const tips = new Map();

  function revoke(user) {
    members.delete(user);
    presence.delete(user);
  }

  function identify(req) {
    for (const [user, token] of members) {
      if (req.headers.authorization === 'Bearer ' + token) return user;
    }
    reject('denied');
  }

  // No suspension between the final membership check and the SQLite decision.
  // A slow sender cannot reserve permission by opening a request before revoke.
  function sync(user, { op, id, pin, text }) {
    let head = writer.read();
    let accepted;
    if (head.epoch !== epoch) reject('denied');
    const owner = user === 'alice';
    if (op === 'share') {
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) ||
          typeof text !== 'string' || !text.isWellFormed() ||
          Buffer.byteLength(text) > 4096) reject();
      if (pin !== head.pin) reject('stale');
      const k = user + '/' + id;
      const prior = tips.get(k);
      if (prior) {
        if (prior.variant.pin !== pin || prior.variant.text !== text) reject();
      } else {
        if (tips.size >= 64) reject();
        const review = writer.review(pin, text);
        const digest = createHash('sha256').update(JSON.stringify([
          'loop-shared-label-v1', session, k, review, pin, text
        ])).digest('hex');
        tips.set(k, { review, variant: { id: 'sha256:' + digest, user, pin, text } });
      }
    } else if (op === 'accept') {
      const tip = [...tips.values()].find(t => t.variant.id === id);
      if (!owner || !tip || !members.has(tip.variant.user)) reject('denied');
      accepted = { id, generation: writer.accept(tip.review, 'label-' + id.slice(7)) };
      head = writer.read();
    } else if (op === 'presence') {
      presence.set(user, performance.now() + ttl);
    } else if (op !== 'read') reject();

    const now = performance.now();
    return {
      project: 'label-project', session, user, owner, accepted, pin: head.pin, text: head.text,
      members: [...members.keys()],
      present: [...presence].filter(([, until]) => until > now).map(([name]) => name),
      variants: [...tips.values()].map(t => t.variant)
        .filter(v => members.has(v.user) && v.pin === head.pin)
    };
  }

  const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Content-Type', 'application/json');
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== url)) reject('denied');
      if (req.method === 'GET' && assets.has(req.url)) {
        res.setHeader('Content-Type', req.url === '/' ? 'text/html; charset=utf-8' : 'text/javascript');
        return res.end(assets.get(req.url));
      }
      if (req.method !== 'POST' || req.url !== '/sync' ||
          req.headers['content-type'] !== 'application/json') reject();
      identify(req);
      const input = await body(req);
      const user = identify(req);
      const payload = JSON.stringify(sync(user, input));
      res.end(payload);
      onResponse?.(user, Buffer.byteLength(payload));
    } catch (err) {
      const error = ['denied', 'stale'].includes(err.message) ? err.message : 'refused';
      res.statusCode = error === 'denied' ? 403 : error === 'stale' ? 409 : 400;
      res.end(JSON.stringify({ error }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const url = 'http://' + host;
  return {
    url, tokens, revoke,
    async close() {
      members.clear();
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , binary, store, mode] = process.argv;
  if (!binary || !store || !['init', 'open'].includes(mode) || !process.stdout.isTTY) {
    throw new Error('Use a private terminal: node server.mjs BINARY STORE init|open');
  }
  if (mode === 'init') seed(binary, store);
  const session = await serve({ binary, store });
  console.log(session.url, session.tokens);
  const input = createInterface({ input: process.stdin });
  console.log('Enter revoke bob to remove Bob, or stop to close.');
  for await (const line of input) {
    if (line === 'stop') break;
    if (line === 'revoke bob') session.revoke('bob');
  }
  await session.close();
}
