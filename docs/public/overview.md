# Build applications with explicit capabilities

Loop Kit helps you build applications from replaceable services. A game might
ask for input from a keyboard during play and from a saved trace during replay.
The host chooses what supplies the input and when to stop listening.

[Try the optical press](https://isaac10334.github.io/loop/playground/?example=press)
in your browser. Print the same illustration through two screens. Look at the
shadows: one screen makes dots, the other draws lines. The screen changes; the
host keeps the job. The [launch article](https://isaac10334.github.io/loop/blog/loop-kit-0-2-0/)
explains the swap.

## Start with an application

| I want to… | Start here | What to look for |
| --- | --- | --- |
| Try Loop without installing anything | [Browser examples](examples.md) | Cut off one listener and see who receives the next event. |
| Run a Rust game on Windows | [Install the CLI](installation.md), then [build and replay a game](quickstart.md) | A resumed trace and a full replay should finish with the same state hash. |
| Make a browser app | [Run the browser starter](quickstart.md#run-the-installed-browser-starter) | Change a [provider option](composition.md) and keep the same button. |
| Add a service to an existing TypeScript app | [Use the standalone SDK](providers.md) | Change one setting to share state between two callers. No CLI required. |
| Run a background service | [Start a headless kit](quickstart.md#run-a-headless-service) | Stop one named instance and watch its timer stop. |
| Publish a Component | [Connect to a registry](marketplace.md) | Fork a test release, then compare the digest and parent ID. |

## What Loop Kit does—and does not do

A **capability** names a service and its exact version. A **provider** implements
it. A **lease** keeps a resource alive. A **scope** groups leases and work so
they can be cancelled and cleaned up together. The [counter walkthrough](concepts.md)
shows why closing one instance leaves another running.

A host kit connects the app, its providers and a renderer when needed. A browser
renderer maps descriptions of controls and events to the DOM; the Windows bridge
supports a smaller set. You can use ordinary TypeScript without WebAssembly.
For a guest Component, the host must support its interfaces and supply only the
imports it authorizes.

Trusted TypeScript and executable config run with host permissions. Matching a
service name or drawing a button doesn't grant access to a document. Try a
[read-only note](native.md#run-actions-and-inspect-denial) to see a real refusal.

## Developer preview

The [Windows CLI v0.3.0](https://github.com/isaac10334/loop/releases/tag/v0.3.0)
creates browser and headless starters that use public npm packages. Keep the
versions each starter pins. The TypeScript native kit still needs a private
package. Check [installation](installation.md) for each distribution channel,
then compare [host support](support.md) and [language compatibility](compatibility.md).

Already using Loop? See [migration from 0.1.1](compatibility.md#migrate-from-011)
or look up [CLI errors and recovery](cli.md#errors-and-recovery).
