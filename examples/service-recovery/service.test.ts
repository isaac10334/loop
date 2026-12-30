import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Service } from './service.js';

function fixture(check: (start: (endpoint: string, id?: string) => Service, path: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'lease-'));
  const path = join(root, 'store.sqlite');
  const services: Service[] = [];
  const ids = new Set<string>();
  try {
    check((endpoint, id = 'press') => {
      const service = new Service(path, id, endpoint, ids.has(id) ? 'resume' : 'create');
      ids.add(id);
      services.push(service);
      return service;
    }, path);
  } finally {
    for (const service of services) service.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test('resume cannot create a new history or reset an existing one', () => {
  fixture((start, path) => {
    expect(() => new Service(path, 'press', 'west', 'resume')).toThrow();
    const service = start('east');
    expect(() => new Service(path, 'unknown', 'west', 'resume')).toThrow('unknown service');
    expect(() => new Service(path, 'press', 'west', 'create')).toThrow();
    expect(service.inspect(service.grant('alice')).version).toBe(0);
  });
});

test('a live former writer stays fenced even when its endpoint returns', () => {
  fixture(start => {
    const old = start('east');
    const stale = old.grant('alice');
    const next = start('west');
    expect(() => old.transfer(stale, 'late', 'bob')).toThrow('fenced');
    expect(() => next.inspect(stale)).toThrow('invalid handle');
    const current = start('east');
    expect(() => old.transfer(stale, 'late', 'bob')).toThrow('fenced');
    expect(() => next.grant('bob')).toThrow('fenced');
    expect(() => old.revoke('alice')).toThrow('fenced');
    const alice = current.grant('alice');
    expect(current.reconcile(alice, 'late', 'bob')).toBe('absent');
    expect(current.inspect(alice)).toEqual({ owner: 'alice', version: 0 });
  });
});

test('ownership must be reacquired and receipts survive a transfer back', () => {
  fixture(start => {
    const service = start('east');
    const alice = service.grant('alice');
    const observer = service.grant('bob');
    expect(() => service.transfer(observer, 'steal', 'carol')).toThrow('ownership');
    service.transfer(alice, 'give', 'bob');
    expect(() => service.transfer(observer, 'return', 'alice')).toThrow('ownership');
    const bob = service.grant('bob');
    expect(() => service.reconcile(bob, 'give', 'bob')).toThrow('conflict');
    service.transfer(bob, 'return', 'alice');
    expect(() => service.transfer(alice, 'new', 'carol')).toThrow('ownership');
    const fresh = service.grant('alice');
    expect(service.transfer(fresh, 'give', 'bob')).toBe('committed');
    expect(() => service.transfer(fresh, 'give', 'carol')).toThrow('conflict');
    expect(service.inspect(fresh)).toEqual({ owner: 'alice', version: 2 });
    const other = start('east', 'cutter');
    expect(() => other.inspect(fresh)).toThrow('invalid handle');
    expect(other.reconcile(other.grant('alice'), 'give', 'bob')).toBe('absent');
  });
});

test('release is local and revocation survives replacement', () => {
  fixture(start => {
    const service = start('east');
    const alice = service.grant('alice');
    const bob = service.grant('bob');
    service.release(bob);
    expect(() => service.inspect(bob)).toThrow('invalid handle');
    const another = service.grant('bob');
    service.revoke('alice');
    expect(() => service.transfer(alice, 'give', 'bob')).toThrow('denied');
    expect(() => service.reconcile(alice, 'give', 'bob')).toThrow('denied');
    expect(service.inspect(another).version).toBe(0);
    const next = start('west');
    expect(() => next.grant('alice')).toThrow('denied');
    expect(() => next.grant('stranger')).toThrow('denied');
  });
});

test('loss of access to the authority leaves the result unknown and blocks writes', () => {
  fixture((start, path) => {
    const service = start('east');
    const alice = service.grant('alice');
    service.transfer(alice, 'give', 'bob');
    const bob = service.grant('bob');
    const partition = new Database(path);
    try {
      partition.exec('BEGIN EXCLUSIVE');
      expect(service.reconcile(alice, 'give', 'bob')).toBe('unknown');
      expect(service.reconcile(bob, 'return', 'alice')).toBe('unknown');
      expect(() => service.transfer(bob, 'return', 'alice')).toThrow('locked');
    } finally {
      partition.close();
    }
    expect(service.reconcile(alice, 'give', 'bob')).toBe('committed');
    expect(service.reconcile(bob, 'return', 'alice')).toBe('absent');
    expect(service.inspect(bob)).toEqual({ owner: 'bob', version: 1 });
  });
});
