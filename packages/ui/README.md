# @loop-kit/ui

Keyed semantic UI data, optimistic frame/event revisions and an independent
recording adapter. DOM, native rendering, placement and permissions belong to hosts.
WIT surfaces own JSON frame/event transport; callbacks stay in the guest.

```ts
import { h, RecordingSurface } from '@loop-kit/ui';
const surface = new RecordingSurface();
surface.render({ revision: 0, root: h('button', { key: 'run', label: 'Run', text: 'Run' }) });
surface.event({ revision: 0, sequence: 1, key: 'run', type: 'activate' });
console.log(await surface.nextEvent());
surface.dispose();
```

Public root exports: `h`, `validateFrame`, `RecordingSurface` and semantic node/frame/event/surface types. No package dependencies. Private source subpaths are not supported.

The surface owner calls `dispose()` to finish pending event reads; semantic data owns no native renderer or permission decisions.

Verify from the repository root with `bun run repo verify ui`; `bun run repo context ui --json` prints ownership, dependencies and entrypoints. `bun run watch` refreshes linked JavaScript and declarations after source edits.

## Personal interactions

Compile a pinned `InteractionProfile` with `compileInteractionProfile` when a
binding changes. Resolve the presented part and logical press position once.
Handle text, IME, modal and recovery input first. Equal-priority matches require
a choice; `inherit` falls through and `disabled` stops lookup.

`beginInteraction` captures the winning rule and base. Feed `sample` the current
logical coordinate and modifiers, including the release. Cancel on capture loss,
revocation, blur or teardown. Keep a stale draft for comparison. Only `propose`
can enter a domain operation, where the host must recheck authority, generation
and document head before committing. Samples are not frame `change` events.

## Registries and reusable descriptions

`createElementRegistry()` defines stable element IDs, property schemas/defaults,
ordered child-slot constraints, events and accessible-label requirements.
`defineElement()` infers custom property types; use `elementProperties()` for
validated defaults. Hosts register trusted renderers independently. Unknown types
fail in `validateFrame`; RecordingSurface accepts the same explicit registry.
Legacy short IDs and string icons remain compatible.

A `range` is a labeled numeric control. Supply finite `min < max`, a positive
finite `step`, and a `value` between the bounds on the decimal step grid rooted
at `min`. The maximum is selectable only if it lies on that grid. Valid `change`
events carry a number and are checked against the current frame's grid; no
coercion is performed. The browser DOM adapter maps this to a native slider
and emits changes on commit, not on every drag movement. This does not add a
native renderer mapping.

```ts
const hours = h('range', { key: 'hours', label: 'Hours', min: 0, max: 24, step: 1, value: 6 });
```

`LiveReadoutPatch`, `LiveReadoutOptions`, `LiveReadoutChannel`, `validateLiveReadoutPatch`
and `validateLiveReadoutOptions` define a portable, focus-safe high-frequency readout
contract (1–240 Hz, capped under `prefers-reduced-motion`). Hosts patch existing leaf
`metric` or `text` nodes in-place without rebuilding sibling controls or moving focus;
interactive control targets are rejected.

`IconRef` describes a symbol, SVG asset identity/path or registered provider, with
semantic size and decorative/image role. Hosts resolve validated resources; image
icons require a label. Product-specific action palettes, shortcut maps, theme
tokens, property editors, and state controllers stay downstream in host
applications.

```ts
import { defineElement, createElementRegistry, elementProperties } from '@loop-kit/ui';
const status = defineElement({ id: 'example:status/v1',
  properties: { text: { type: 'string', default: 'Ready' } },
  children: { max: 0 }, events: [],
  accessibility: { labelRequired: false, role: 'status' } });
const registry = createElementRegistry([status.definition]);
console.log(elementProperties(status.node('status', {}), registry).text);
```
