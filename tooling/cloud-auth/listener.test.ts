import { generateKeyPairSync } from 'node:crypto';
import { expect, test } from 'bun:test';
import { listener } from './serve';
import { supervisedSettings } from '../cloud-auth';

test('supervision requires a fixed HTTPS origin, private state and a separate writer', () => {
  const origin = 'https://desk.example.test';
  const settings = (overrides = {}) => supervisedSettings({ origin, ...overrides }, '/run/credentials/desk', '/var/lib/desk');
  const registry = { tenant: 'sandbox', origin: 'http://127.0.0.1:8788' };
  expect(settings({ bootstrap: true }).https.origin).toBe(origin);
  expect(settings({ registry }).directory).toBe('/var/lib/desk');
  expect(() => listener(8791, undefined, true)).toThrow();
  expect(() => supervisedSettings({ origin }, '/run/credentials/desk', '')).toThrow();
  for (const invalid of ['http://desk.example.test', 'https://127.0.0.1', 'https://localhost', `${origin}:8791`,
    `${origin}/`, `${origin}?login`, 'https://user@desk.example.test', 'https://bad-.example.test']) {
    expect(() => settings({ origin: invalid })).toThrow();
  }
  for (const bad of [{ github: {} }, { https: {} }, { bootstrap: true, registry }, { registry: null },
    { registry: { ...registry, tenant: 'other' } }, { registry: { ...registry, origin: 'http://127.0.0.1:8787' } }]) {
    expect(() => settings(bad)).toThrow();
  }
});

test('supervised GitHub import requires an explicit sandbox binding after bootstrap', () => {
  const origin = 'https://desk.example.test';
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const binding = { tenant: 'sandbox', orgId: crypto.randomUUID(), projectId: crypto.randomUUID(),
    repo: 'team/example', installationId: 1, repositoryId: 2 };
  const github = { appId: '42', privateKey, binding, webhookSecret: 'x'.repeat(32) };
  const settings = (input: object) => supervisedSettings({ origin, ...input }, '/run/credentials/desk', '/var/lib/desk');
  expect(settings({}).github).toBeUndefined();
  const configured = settings({ github }).github!;
  expect(configured.binding).toEqual(binding);
  expect(configured).not.toHaveProperty('privateKey');
  expect(() => settings({ github, bootstrap: true })).toThrow();
  for (const patch of [{ privateKey: 'invalid' }, { origin }, { binding: { ...binding, tenant: 'foreign' } },
    { binding: { ...binding, repositoryId: 0 } }, { binding: { ...binding, repo: 'team/..' } }]) {
    expect(() => settings({ github: { ...github, ...patch } })).toThrow();
  }
});

test('only the local default uses HTTP; explicit TLS must name one canonical origin and both files', () => {
  const origin = 'https://desk.example.test:8791';
  const config = { origin, certFile: 'test.crt', keyFile: 'test.key' };
  expect(listener(8791)).toEqual({ origin: 'http://localhost:8791' });
  expect(listener(8791, config).origin).toBe(origin);
  expect(listener(8791, config).tls).toBeDefined();
  for (const invalid of ['http://localhost:8791', 'https://desk.example.test', 'https://user@desk.example.test:8791',
    `${origin}/`, `${origin}/auth`, `${origin}?bad`, `${origin}#fragment`]) {
    expect(() => listener(8791, { ...config, origin: invalid })).toThrow();
  }
  for (const field of ['keyFile', 'certFile']) expect(() => listener(8791, { ...config, [field]: '' })).toThrow();
});
