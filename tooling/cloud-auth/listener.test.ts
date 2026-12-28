import { expect, test } from 'bun:test';
import { listener } from './serve';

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
