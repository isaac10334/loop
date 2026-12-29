import assert from 'node:assert/strict';

// Trusted fixture for one immutable key. Reopening mutable or unique resources
// would require a separate compatibility review.
export function createProvider(version, adapter) {
  let granted = true;
  const live = new Set();
  const calls = [];
  const drops = { client: 0, provider: 0 };

  function check(key) {
    if (!granted) throw new Error('palette grant revoked');
    assert.equal(key, 42);
  }

  function palette(owner) {
    class Swatch {
      constructor(key) {
        check(key);
        this.key = key;
        live.add(this);
      }

      [Symbol.dispose]() {
        assert(live.delete(this), 'double drop');
        drops[owner]++;
      }
    }

    return {
      Swatch,
      open(key) {
        check(key);
        calls.push([owner, 'open', key]);
        return new Swatch(key);
      },
      value(s) {
        assert(s instanceof Swatch && live.has(s), 'foreign or expired swatch');
        try {
          check(s.key);
          calls.push([owner, 'value', s.key]);
          return s.key;
        } finally {
          if (owner === 'provider') s[Symbol.dispose]();
        }
      },
    };
  }

  const colors = palette(version === 1 ? 'client' : 'provider');
  if (adapter) {
    assert.equal(version, 2);
    const borrower = palette('client');
    // Each v1 borrow makes a fresh v2 transfer. The outer handle stays
    // client-owned until the guest explicitly drops it.
    const bridge = {
      ...borrower,
      value(s) {
        return colors.value(colors.open(borrower.value(s)));
      },
    };
    return session(bridge);
  }
  return session(colors);

  function session(imports) {
    return {
      imports,
      revoke() { granted = false; },
      // Only finalize after guest entry has returned or trapped. A normal
      // borrow stays valid until the client drops it.
      dispose() {
        granted = false;
        for (const handle of live) handle[Symbol.dispose]();
      },
      report() { return { calls: calls.slice(), drops: { ...drops }, live: live.size }; },
    };
  }
}
