# Consume a capability and implement a provider

Start with two counters. Both ask for exactly the same service. If the first
counter increments twice, what should the second one see? In Loop Kit, the
provider registration decides whether the two callers share state.

## A complete TypeScript service

You need Bun (the examples use 1.3.14) and an empty directory outside any
workspace. No Loop CLI, browser or Rust toolchain is required. In that directory,
create `package.json` containing `{"private":true,"type":"module"}` and install
the two [public SDK packages](installation.md):

```sh
bun add --exact --ignore-scripts @loop-kit/capabilities@0.1.3 @loop-kit/host@0.1.3
```

Save this as `counter.ts`:

```ts
import { defineCapability } from '@loop-kit/capabilities';
import { createHost } from '@loop-kit/host';

const counter = defineCapability<{ increment(): number }>({
  id: 'example:counter/value', version: '1.0.0',
});
await using host = createHost();
host.provide(counter, {
  create({ signal }) {
    let count = 0;
    return {
      increment() {
        signal.throwIfAborted();
        return ++count;
      },
    };
  },
}, { lifetime: 'acquisition' });

await using scope = host.scope({ name: 'Counter application' });
await using first = await scope.acquire(counter);
await using second = await scope.acquire(counter);
console.log(first.value.increment(), first.value.increment(), second.value.increment());
```

Run `bun counter.ts`. Expect `1 2 1`: each acquisition calls `create` and gets a
fresh count. Change `'acquisition'` (the default) to `'shared'` and run again.
Now you get `1 2 3`. The first lease keeps the service alive while the second
acquires it. When both leases close, that shared count goes away. Run the file
again to start from zero.

`await using` releases the leases, scope and host in reverse order, even if an
operation throws. A **lease** is one caller's claim on a resource. Its `signal`
tracks that caller; the `signal` inside `create` tracks the resource. Closing
one shared lease doesn't cancel the other.

## Compose a provider into a kit

In the [installed browser starter](quickstart.md#run-the-installed-browser-starter),
follow the greeting from configuration to button:

1. `src/status.ts` defines `example:hello/status` at version `1`. Its plugin
   declares a provider named `main` and identifies `setup` in `src/status-provider.ts`.
2. `setup` registers the shared provider and ties unregistration to the launch
   scope. The browser checks that the actual registrations match the declaration.
3. `src/app.ts` calls `await scope.bind(status, 'main').acquire()`. If `main`
   is missing, the host won't substitute an unnamed provider. Version `1.0.0`
   would also fail to match `1`.

Use the host and scope the kit supplies. Creating a second host would leave the
app looking for `main` in an empty registry. See [composition](composition.md)
to change the provider without replacing the renderer.

## Authority and cleanup

A registration answers *which implementation?* The provider still has to decide
*may this caller perform this operation?* Try the in-memory document owner from
the [Component adapter](../../packages/component-polyengine/README.md). This
example uses only the host API; it doesn't start a worker or load a Component.

```sh
bun add --exact --ignore-scripts @loop-kit/component-polyengine@0.1.3
```

Save this as `access.ts` and run `bun access.ts`:

```ts
import { createDocumentOwner, DocumentOperationError } from '@loop-kit/component-polyengine';

const owner = createDocumentOwner({
  source: 'original',
  authorize: (principal, operation) => principal === 'viewer' && operation === 'read',
});
const signal = new AbortController().signal;
try {
  const grant = owner.issue({ principal: 'viewer', read: true, write: false });
  const copy = await owner.read(grant, signal);
  owner.revoke(grant);
  try {
    await owner.read(grant, signal);
    throw new Error('Unexpected read after revocation');
  } catch (error) {
    if (!(error instanceof DocumentOperationError) || error.failure.kind !== 'revoked') throw error;
    console.log(error.failure.kind, copy.source);
  }
} finally {
  owner.dispose();
}
```

Expect `revoked original`. The owner checked the second read and refused it.
The first read already returned a copy. Revocation can't erase that copy or undo
a committed write. Keep the owner and policy in trusted code; give a consumer
only the operations it needs.

A scope can't intercept a JavaScript function copied out of `lease.value` either.
Check cancellation and permissions inside sensitive operations. Register cleanup
before awaiting more initialization and await disposal on failure. Use
[`host.inspect()`](../../packages/host/README.md) to check registrations,
bindings and outstanding leases without exposing service values or grants.
