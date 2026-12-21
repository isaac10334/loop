# loop-core

Portable, deterministic Rust micro-kernel primitives for Loop.

`loop-core` contains no Tokio, Wasmtime, Wry/Tao, filesystem, network, or
process I/O dependencies and compiles cleanly for `wasm32` targets.

## Modules

- `capability`: nominal capability/version identity validation and an in-memory
  object-capability host state machine (registrations, scopes, leases,
  deterministic once-only disposal) verified against
  `conformance/capability-host@1.0/vectors.json`.
- `document`: portable document budgets, rights, snapshot/failure models,
  in-memory transactional storage, and compare-and-swap (CAS) policy.
- `json`: strict bounded finite JSON decoder that rejects duplicate decoded
  keys and excessive nesting.
- `selection`: read-only, deterministic previews of whole-object UTF-8 replacements
  for a closed graph. Rechecks compare transitive reads, contracts and topology
  and recompute the aggregate byte limit. A preview never authorizes execution.
- `surface`: bounded semantic UI frame and event validator/state machine
  aligned with `contracts/ui/wit/surfaces.wit`.

## Preview named object replacements

`loop workspace selection` reads one strict JSON document (up to 2 MiB) from stdin.
It does not open a workspace store. For example, save this as `propose.json` and
run `loop workspace selection < propose.json` in a POSIX shell:

```json
{
  "format": "loop-object-selection-v1",
  "snapshot": {
    "authority": "studio",
    "policy": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    "byte_limit": 64,
    "objects": {
      "title": {
        "contract": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
        "requires": {},
        "source": "Starter"
      }
    }
  },
  "operation": {"op":"propose", "object":"title", "source":"My tool"}
}
```

The digests above are stand-ins. Use your trusted host's policy and contract pins.
Object names are stable within the authority, not inferred from file paths. Each
`requires` entry maps another object name to its expected contract digest. Keep
`parent` from returned revisions. Include every dependency; if you cannot bound
reads to that graph, do not rely on this preview for incremental verification.

Replace `operation` with `{"op":"preview","proposals":[...]}` using the returned
`proposal` objects from the same snapshot. Compare `affected`, `bytes` and the
candidate sources. To recompute on a later `snapshot`, use `op: "recheck"` with
`proposals` and the `original` snapshot. Changes to a read, policy or topology
require a fresh proposal. Recheck produces a new selection on a changed base,
not permission to reuse earlier approval. Refusal returns a JSON `finding` and
nonzero status, never a partial candidate. The caller owns persistence, source
validation, policy enforcement, and any eventual activation.

### Compare object generations

Set `snapshot` to the newer graph and `operation` to `{"op":"compare","original":OLD}`,
where `OLD` is the complete earlier snapshot. Both graphs must validate. The
`comparison` result identifies `from` and `to` by generation digest. It lists
changed fields by stable key in `changes` without returning source text. A new
key and a missing key count as addition and removal, even with identical text.

`affected` includes the changed keys and their transitive consumers in either
graph. To explain an indirect change, follow `before_via` or `after_via` from
a consumer toward a changed key. Each map gives one shortest route in its own
graph. Changes to authority, policy or byte limit appear in `global` and widen
impact to every key in both snapshots. Matching names across authorities do not
prove a shared identity. Comparison cannot establish ancestry, approve a change
or detect undeclared dependencies.

### Pick one upstream change

Use the local `snapshot` as the destination. Set `operation` to an object with
these fields (the entire request still has a 2 MiB limit):

| Field | Value |
| --- | --- |
| `op` | `"pick"` |
| `object` | One stable key whose correspondence you have verified in both projects |
| `original`, `upstream` | Complete earlier and later snapshots from the same upstream authority, distinct from the local one |
| `destination` | Exact local generation from `decisions show` |
| `origin` | `sha256:` digest of your verified source record, including both immutable upstream pins and their object mapping |

The operation checks both upstream graphs, keeps their authority, policy and
budget fixed, and checks contracts and dependency edges for the object and all
its requirements across the three snapshots. Each required local payload must
match the later upstream payload. A divergent edit to the chosen object blocks
the pick. Resolve it explicitly rather than changing the recorded base.

If the chosen payload already matches, `unchanged` returns no candidate. Otherwise
the preview changes only that local payload and its parent revision. `pick.from`
and `pick.to` identify the upstream generations. The selection binds those pins,
`origin`, the object and the local base. Other upstream changes remain unpicked.
The caller must authenticate the source record and check ancestry and ordering.
Loop does not contact Git or infer a shared history from matching text.

### Resolve competing writes

After a `collision`, compare the two proposals named by `first` and `second`.
Send `{"op":"resolve","conflicts":[A,B],"source":"Reviewed replacement"}`
as the operation on their original snapshot, substituting both complete proposal
objects for `A` and `B`. This accepts exactly two distinct, ordinary replacements
of one object. Order does not matter. The returned proposal retains both originals
in `resolves`. Its ID binds their IDs, the base, object and chosen source, even
when you keep one side unchanged.

Preview the successor **instead of** the originals, together with the other
selected proposals. Budget and dependency checks still apply. Two resolutions
of the same object still collide. A successor cannot move to a different base
through `recheck`. If the base changed, inspect the new source and prepare fresh
proposals. Nested resolutions and automatic text merging are unsupported.
