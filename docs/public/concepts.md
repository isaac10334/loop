# Concepts

Open the [browser counter](https://isaac10334.github.io/loop/docs/_demo/index.html)
in two tabs. Increment one, then stop it. The other tab keeps its own count and
stays usable. To understand why, follow one button press through the app.

## Applications and host kits

An **application** exports a startup function. Its **host kit** creates the
runtime, connects services and handles shutdown. A **target** in trusted config
selects the kit and entry point. An **instance** is one launch, with its own
state and resources. Each tab in the experiment starts its own instance.

The browser kit runs browser-safe TypeScript. With the DOM renderer it can show
native HTML controls. A [headless kit](composition.md#run-without-a-window)
needs no renderer. The private native kit uses Rust/Wasmtime and Tao/Wry; its
surface bridge can connect a trusted Bun application but doesn't sandbox it.

## Capabilities, contracts and providers

A **capability** pairs an exact ID and version with a service type. A
**provider** implements it. The host registers the provider; the app acquires
access to the service through a scope. In the counter, the app asks for
`example:counter/value` at version `1`, with service name `primary`. It calls
`increment` without knowing where the provider stores the count.

Here's a smaller definition for a clock:

```ts
import { defineCapability } from '@loop-kit/capabilities';
interface Clock { now(): number }
const clock = defineCapability<Clock>({ id: 'example:time/clock', version: '1.0.0' });
```

The definition neither implements a clock nor authorizes a read. Having the
same TypeScript shape can't satisfy a different ID or version. Try the
[standalone provider example](providers.md) to see how registration and
acquisition work.

## Semantic UI and Components

The counter sends a **surface** a frame describing a button keyed `increment`.
A **renderer** maps that description to a platform control. A click or keyboard
activation becomes an event with a key, sequence number and frame revision.
The app checks the event, calls the provider and renders the next revision.
The key identifies a control; it isn't a permission token.

A **WebAssembly Component** is an executable with declared imports and exports,
not a UI element or React component. WebAssembly Interface Types (**WIT**)
describe those interfaces and resource ownership across languages. The host
checks the selected world and profile and supplies only granted imports.
Ordinary TypeScript providers, config callbacks and DOM adapters don't need a
WIT world, a Rust crate or a Component runtime.

## Grants and support are separate

The [support catalog](support.md) can tell you whether a host implements a
document API. A **grant** tells the provider what a particular caller may do.
For example, a document owner checks the caller, read/write rights and grant
generation on each operation. Try [revoking a read](providers.md#authority-and-cleanup)
or [denying a note write](native.md#run-actions-and-inspect-denial).

Receiving a button event doesn't authorize raw DOM access, global keyboard
capture, native windows, files or network access. Those integrations need their
own host policy and cleanup.

## Resources, scopes and disposal

A **resource** is an instance the provider creates. A **lease** represents one
caller's claim on it. A **scope** groups leases and tasks. When you stop the
counter, the kit closes pending event reads, cancels work and waits for cleanup.
The app borrows the surface; the kit disposes it. The second tab owns a
different resource, which is why its count survives.

Providers register cleanup as they acquire resources. Revoking a parent scope
also revokes its children. JavaScript can ignore cancellation or keep a copied
service reference; closing a scope can't intercept that reference or undo a
write. [Worker termination and native execution](compatibility.md) have different
limits.

## Debug a missing service

Follow the same path in reverse. Where did the request stop?

- **Nothing started.** Check the selected project, target and instance. Use
  `loop inspect . --json` in a browser or headless starter before evaluating
  config. If config trust is missing, [review the inputs](composition.md)
  rather than treating a trust flag as a general fix.
- **Acquisition failed.** In trusted host code, check `host.inspect()` for the
  provider registration, exact capability version, service name and live scope.
  A named lookup never falls back to the default. Confirm the app uses the kit's
  host rather than a second one.
- **An operation was refused.** Check the caller's rights and whether the grant
  was revoked. A fresh lease doesn't restore a revoked document grant.
- **Shutdown hangs.** Check outstanding tasks and event reads. A pending task
  must return when its owner cancels it. Don't have cleanup await the same
  shutdown that's waiting for that cleanup.

For process-level errors and stale reservations, use the
[CLI recovery guide](cli.md#errors-and-recovery).
