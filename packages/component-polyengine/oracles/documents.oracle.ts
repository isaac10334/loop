/**
 * This oracle owns the nominal document capability, serialized CAS, and WIT
 * boundary-budget promises of `createDocumentOwner` and the four boundary
 * validators (`checkSource`, `checkDocumentResult`, `checkExpectedRevision`,
 * `checkDocumentFailure`), checked at every operation result, snapshot, and
 * inspection checkpoint. It owns `src/documents.ts#createDocumentOwner`,
 * `src/documents.ts#checkSource`, `src/documents.ts#checkDocumentResult`,
 * `src/documents.ts#checkExpectedRevision`, and
 * `src/documents.ts#checkDocumentFailure`.
 *
 * ```ts
 * const owner = createDocumentOwner({ source: "v0", authorize })
 * const grant = owner.issue({ principal: "alice", read: true, write: true })
 * await owner.write(grant, "0", "v1", signal) // → { revision: "1", source: "v1" }
 * await owner.write(grant, "0", "v2", signal) // → DocumentOperationError({ kind: "conflict", value: { revision: "1", source: "v1" } })
 * owner.advanceGeneration()
 * await owner.read(grant, signal) // → DocumentOperationError({ kind: "revoked" })
 * checkSource("€".repeat(349526)) // → throws DocumentOperationError({ kind: "invalid-source" }) (> 1 MiB UTF-8)
 * ```
 *
 * Why can a `write` that passed initial authorization and entered
 * `beforeOperation` still reject with `revoked`, `cancelled`, `denied`, or
 * `conflict` without mutating the document? Because the owner re-validates
 * ticket ownership, revocation, generation, cancellation, and live policy
 * immediately after `await beforeOperation`, right before the synchronous CAS
 * linearization point. Likewise, why does checking `string.length` alone fail
 * the boundary budget? Because UTF-8 encodings of multibyte characters exceed
 * code-unit length, so `.length > limit` is only a fast-path reject ahead of
 * exact UTF-8 byte counting.
 *
 * Five moving parts govern the contract: the **generation** counter on the
 * owner, each **nominal grant** bound to `(owner, principal, read, write,
 * generation, revoked)`, the **live policy** callback consulted on every use,
 * the **CAS revision** incremented only on committed writes, and the **UTF-8
 * byte budgets** (1 MiB source, 1 MiB + 256 B result, 128 B revision, 64 KiB
 * invalid-source message).
 *
 * Laws:
 * - For every sequence of `issue`, `revoke`, `advanceGeneration`, `setPolicy`,
 *   `read`, `write`, concurrent 2-writer CAS races, and `dispose` calls, the
 *   observed outcome, frozen `snapshot`, and `inspect()` counters match the
 *   independent state-machine model, with `pendingOperations` incremented
 *   during `beforeOperation` and returned to zero after every settled call,
 *   and with mid-flight revocation, generation advance, disposal, cancellation,
 *   or policy denial preventing commit (`src/documents.ts` TSDoc and
 *   `test/documents.test.ts`).
 * - For every candidate payload passed to `checkSource`, `checkDocumentResult`,
 *   `checkExpectedRevision`, and `checkDocumentFailure`, the validator accepts
 *   if and only if the value satisfies the exact UTF-8 byte budget and strict
 *   plain-record WIT failure shape, without invoking accessor getters or
 *   accepting non-plain prototypes, symbol keys, non-enumerable keys, or extra
 *   fields (`src/documents.ts` TSDoc and `test/documents.test.ts`).
 *
 * The pure reference models compute expected outcomes from the plan alone
 * without calling production. Constructed histories force every critical state
 * (CAS commit, CAS conflict, concurrent 2-writer race, mid-flight cancel/
 * revoke/generation/dispose/policy-flip, foreign/forged grants, attenuated
 * write denial, invalid grant shapes, idempotent dispose, and UTF-8 boundary
 * edges). The driver captures every thrown error as plain observation data and
 * always disposes created owners before returning.
 *
 * Limits: `beforeOperation` throwing an arbitrary non-cancellation host error
 * is not modeled as a separate action because the contract specifies
 * cooperative abort/revocation hooks rather than storage error translation.
 * Strings containing unpaired UTF-16 surrogates are excluded from generated
 * multibyte payloads because `TextEncoder` replaces each lone surrogate with
 * U+FFFD (3 bytes) per WHATWG Encoding rather than rejecting it.
 */

import * as fc from 'fast-check'
import {
  differs,
  oracleProperty,
  pass,
  type Observation,
  type Verdict,
} from '@tanstack/oracles'
import {
  createDocumentOwner,
  DocumentOperationError,
  checkSource,
  type DocumentGrant,
  type DocumentOwner,
} from '../src/index.js'
import {
  checkDocumentFailure,
  checkDocumentResult,
  checkExpectedRevision,
} from '../src/documents.js'

// ---------------------------------------------------------------------------
// Shared constants (independent of production runtime)
// ---------------------------------------------------------------------------

const MODEL_SOURCE_BYTES = 1_048_576
const MODEL_RESULT_BYTES = MODEL_SOURCE_BYTES + 256
const MODEL_REVISION_BYTES = 128
const MODEL_INVALID_SOURCE_BYTES = 65_536

const utf8ByteLength = (text: string): number =>
  Buffer.byteLength(text, 'utf8')

// ---------------------------------------------------------------------------
// Property 1: Stateful DocumentOwner lifecycle, nominal grants, and CAS
// ---------------------------------------------------------------------------

type Principal = 'alice' | 'bob'
type GrantTarget =
  | { readonly kind: 'issued'; readonly index: number }
  | { readonly kind: 'foreign' }
  | { readonly kind: 'forged' }

type Midflight =
  | 'none'
  | 'cancel'
  | 'revoke'
  | 'generation'
  | 'dispose'
  | 'deny-policy'

type InvalidIssueVariant =
  | 'null'
  | 'array'
  | 'class'
  | 'symbol-key'
  | 'extra-key'
  | 'missing-key'
  | 'getter'
  | 'empty-principal'
  | 'long-principal'
  | 'non-string-principal'
  | 'bad-read'
  | 'bad-write'

type LifecycleAction =
  | {
      readonly kind: 'issue'
      readonly principal: Principal
      readonly read: boolean
      readonly write: boolean
      readonly nullProto: boolean
      readonly exact256: boolean
    }
  | {
      readonly kind: 'issue-invalid'
      readonly variant: InvalidIssueVariant
    }
  | {
      readonly kind: 'revoke'
      readonly target: GrantTarget
    }
  | { readonly kind: 'advance-generation' }
  | {
      readonly kind: 'set-policy'
      readonly principal: Principal
      readonly op: 'read' | 'write'
      readonly allowed: boolean
    }
  | {
      readonly kind: 'read'
      readonly target: GrantTarget
      readonly preAborted: boolean
      readonly midflight: Midflight
    }
  | {
      readonly kind: 'write'
      readonly target: GrantTarget
      readonly expectedRevision:
        | 'current'
        | 'stale'
        | 'oversized-utf8'
        | 'oversized-len'
      readonly nextSource:
        | 'short'
        | 'utf8-ok'
        | 'oversized-utf8'
        | 'oversized-len'
      readonly tag: number
      readonly preAborted: boolean
      readonly midflight: Midflight
    }
  | {
      readonly kind: 'concurrent-write'
      readonly targetA: GrantTarget
      readonly targetB: GrantTarget
      readonly firstToResume: 0 | 1
      readonly tagA: number
      readonly tagB: number
    }
  | { readonly kind: 'dispose' }

interface LifecycleHistory {
  readonly initialSource: string
  readonly initialSourceOversized: boolean
  readonly initialPolicy: {
    readonly aliceRead: boolean
    readonly aliceWrite: boolean
    readonly bobRead: boolean
    readonly bobWrite: boolean
  }
  readonly actions: readonly LifecycleAction[]
}

interface ModelGrant {
  readonly principal: Principal
  readonly read: boolean
  readonly write: boolean
  readonly generation: number
  revoked: boolean
}

interface ModelInspect {
  readonly closed: boolean
  readonly generation: number
  readonly liveGrants: number
  readonly pendingOperations: number
}

interface ModelSnapshot {
  readonly revision: string
  readonly source: string
  readonly frozen: boolean
}

type OpOutcome =
  | { readonly ok: true; readonly snapshot: ModelSnapshot }
  | {
      readonly ok: false
      readonly errorType: 'DocumentOperationError'
      readonly failure:
        | { readonly kind: 'denied' | 'revoked' | 'cancelled' }
        | { readonly kind: 'invalid-source'; readonly value: string }
        | {
            readonly kind: 'conflict'
            readonly value: { readonly revision: string; readonly source: string }
          }
        | { readonly kind: string; readonly malformed: true }
    }
  | { readonly ok: false; readonly errorType: 'TypeError'; readonly message: string }
  | { readonly ok: false; readonly errorType: 'UnexpectedError'; readonly message: string }

interface StepExpectation {
  readonly actionKind: LifecycleAction['kind']
  readonly outcome: unknown
  readonly midflightPending: number | null
  readonly snapshot: ModelSnapshot
  readonly inspect: ModelInspect
}

/**
 * Pure reference model for DocumentOwner. Tracks revision, source, generation,
 * closed status, per-principal policy, and issued nominal grants without
 * importing any production code.
 */
function runLifecycleModel(history: LifecycleHistory): {
  readonly initOutcome:
    | { readonly ok: true }
    | {
        readonly ok: false
        readonly errorType: 'DocumentOperationError'
        readonly failure: { readonly kind: 'invalid-source'; readonly value: string }
      }
  readonly steps: readonly StepExpectation[]
  readonly states: readonly string[]
} {
  if (history.initialSourceOversized) {
    return {
      initOutcome: {
        ok: false,
        errorType: 'DocumentOperationError',
        failure: {
          kind: 'invalid-source',
          value: 'Source exceeds 1MiB UTF-8',
        },
      },
      steps: [],
      states: ['invalid-initial-source'],
    }
  }
  let source = history.initialSource
  let revision = 0
  let generation = 0
  let closed = false
  const policy: Record<Principal, { read: boolean; write: boolean }> = {
    alice: {
      read: history.initialPolicy.aliceRead,
      write: history.initialPolicy.aliceWrite,
    },
    bob: {
      read: history.initialPolicy.bobRead,
      write: history.initialPolicy.bobWrite,
    },
  }
  const grants: ModelGrant[] = []
  const reachedStates = new Set<string>()

  const snap = (): ModelSnapshot => ({
    revision: String(revision),
    source,
    frozen: true,
  })

  const liveGrantsCount = (): number =>
    closed
      ? 0
      : grants.filter((g) => !g.revoked && g.generation === generation).length

  const insp = (): ModelInspect => ({
    closed,
    generation,
    liveGrants: liveGrantsCount(),
    pendingOperations: 0,
  })

  const resolveGrant = (target: GrantTarget): ModelGrant | null => {
    if (target.kind !== 'issued') return null
    if (grants.length === 0) return null
    return grants[target.index % grants.length] ?? null
  }

  const checkGrant = (
    target: GrantTarget,
    op: 'read' | 'write',
    aborted: boolean,
  ):
    | null
    | {
        readonly ok: false
        readonly errorType: 'DocumentOperationError'
        readonly failure: { readonly kind: 'denied' | 'revoked' | 'cancelled' }
      } => {
    const g = resolveGrant(target)
    if (!g) {
      return {
        ok: false,
        errorType: 'DocumentOperationError',
        failure: { kind: 'denied' },
      }
    }
    if (closed || g.revoked || g.generation !== generation) {
      return {
        ok: false,
        errorType: 'DocumentOperationError',
        failure: { kind: 'revoked' },
      }
    }
    if (aborted) {
      return {
        ok: false,
        errorType: 'DocumentOperationError',
        failure: { kind: 'cancelled' },
      }
    }
    const hasRight = op === 'read' ? g.read : g.write
    if (!hasRight || !policy[g.principal][op]) {
      return {
        ok: false,
        errorType: 'DocumentOperationError',
        failure: { kind: 'denied' },
      }
    }
    return null
  }

  const applyMidflight = (
    midflight: Midflight,
    target: GrantTarget,
    op: 'read' | 'write',
  ): boolean => {
    if (midflight === 'cancel') {
      reachedStates.add('midflight-cancel')
      return true
    }
    if (midflight === 'revoke') {
      const g = resolveGrant(target)
      if (g) g.revoked = true
      reachedStates.add('midflight-revoke')
      return false
    }
    if (midflight === 'generation') {
      generation++
      reachedStates.add('midflight-generation')
      return false
    }
    if (midflight === 'dispose') {
      if (!closed) {
        closed = true
        generation++
      }
      reachedStates.add('midflight-dispose')
      return false
    }
    if (midflight === 'deny-policy') {
      const g = resolveGrant(target)
      if (g) policy[g.principal][op] = false
      reachedStates.add('midflight-policy-flip')
      return false
    }
    return false
  }

  const steps: StepExpectation[] = []

  for (const action of history.actions) {
    if (action.kind === 'issue') {
      if (closed) {
        steps.push({
          actionKind: action.kind,
          outcome: {
            ok: false,
            errorType: 'TypeError',
            message: 'Invalid document grant',
          },
          midflightPending: null,
          snapshot: snap(),
          inspect: insp(),
        })
      } else {
        grants.push({
          principal: action.principal,
          read: action.read,
          write: action.write,
          generation,
          revoked: false,
        })
        steps.push({
          actionKind: action.kind,
          outcome: { ok: true, grantOpaque: true },
          midflightPending: null,
          snapshot: snap(),
          inspect: insp(),
        })
      }
      continue
    }

    if (action.kind === 'issue-invalid') {
      reachedStates.add('invalid-grant-rejected')
      const fieldsVariants: ReadonlySet<InvalidIssueVariant> = new Set([
        'null',
        'array',
        'class',
        'symbol-key',
        'extra-key',
        'missing-key',
        'getter',
      ])
      const expectedMessage = fieldsVariants.has(action.variant)
        ? 'Invalid document grant fields'
        : 'Invalid document grant'
      steps.push({
        actionKind: action.kind,
        outcome: {
          ok: false,
          errorType: 'TypeError',
          message: expectedMessage,
          getterTouched: false,
        },
        midflightPending: null,
        snapshot: snap(),
        inspect: insp(),
      })
      continue
    }

    if (action.kind === 'revoke') {
      const g = resolveGrant(action.target)
      if (!g) {
        if (action.target.kind === 'foreign') {
          reachedStates.add('foreign-grant-denied')
        }
        steps.push({
          actionKind: action.kind,
          outcome: {
            ok: false,
            errorType: 'DocumentOperationError',
            failure: { kind: 'denied' },
          },
          midflightPending: null,
          snapshot: snap(),
          inspect: insp(),
        })
      } else {
        g.revoked = true
        steps.push({
          actionKind: action.kind,
          outcome: { ok: true },
          midflightPending: null,
          snapshot: snap(),
          inspect: insp(),
        })
      }
      continue
    }

    if (action.kind === 'advance-generation') {
      generation++
      steps.push({
        actionKind: action.kind,
        outcome: { ok: true },
        midflightPending: null,
        snapshot: snap(),
        inspect: insp(),
      })
      continue
    }

    if (action.kind === 'set-policy') {
      policy[action.principal][action.op] = action.allowed
      steps.push({
        actionKind: action.kind,
        outcome: { ok: true },
        midflightPending: null,
        snapshot: snap(),
        inspect: insp(),
      })
      continue
    }

    if (action.kind === 'dispose') {
      if (closed) {
        reachedStates.add('dispose-idempotent')
      } else {
        closed = true
        generation++
      }
      steps.push({
        actionKind: action.kind,
        outcome: { ok: true },
        midflightPending: null,
        snapshot: snap(),
        inspect: insp(),
      })
      continue
    }

    if (action.kind === 'read') {
      const preErr = checkGrant(action.target, 'read', action.preAborted)
      if (preErr) {
        if (action.target.kind === 'foreign') {
          reachedStates.add('foreign-grant-denied')
        }
        steps.push({
          actionKind: action.kind,
          outcome: preErr,
          midflightPending: null,
          snapshot: snap(),
          inspect: insp(),
        })
        continue
      }
      const midAborted = applyMidflight(action.midflight, action.target, 'read')
      const postErr = checkGrant(
        action.target,
        'read',
        action.preAborted || midAborted,
      )
      if (!postErr) reachedStates.add('read-success')
      const outcome: OpOutcome = postErr ?? { ok: true, snapshot: snap() }
      steps.push({
        actionKind: action.kind,
        outcome,
        midflightPending: 1,
        snapshot: snap(),
        inspect: insp(),
      })
      continue
    }

    if (action.kind === 'write') {
      const nextText =
        action.nextSource === 'short'
          ? `v-${action.tag}`
          : action.nextSource === 'utf8-ok'
            ? `é-${action.tag}`
            : action.nextSource === 'oversized-utf8'
              ? '€'.repeat(349_526) // 1,048,578 UTF-8 bytes > 1 MiB, length 349,526 <= 1 MiB
              : 'x'.repeat(MODEL_SOURCE_BYTES + 1)

      if (utf8ByteLength(nextText) > MODEL_SOURCE_BYTES) {
        steps.push({
          actionKind: action.kind,
          outcome: {
            ok: false,
            errorType: 'DocumentOperationError',
            failure: {
              kind: 'invalid-source',
              value: 'Source exceeds 1MiB UTF-8',
            },
          },
          midflightPending: null,
          snapshot: snap(),
          inspect: insp(),
        })
        continue
      }

      const expRev =
        action.expectedRevision === 'current'
          ? String(revision)
          : action.expectedRevision === 'stale'
            ? `stale-${revision + 1}`
            : action.expectedRevision === 'oversized-utf8'
              ? 'é'.repeat(65) // 130 UTF-8 bytes > 128, length 65 <= 128
              : 'r'.repeat(MODEL_REVISION_BYTES + 1)

      if (utf8ByteLength(expRev) > MODEL_REVISION_BYTES) {
        steps.push({
          actionKind: action.kind,
          outcome: {
            ok: false,
            errorType: 'DocumentOperationError',
            failure: {
              kind: 'invalid-source',
              value: 'Invalid expected revision',
            },
          },
          midflightPending: null,
          snapshot: snap(),
          inspect: insp(),
        })
        continue
      }

      const preErr = checkGrant(action.target, 'write', action.preAborted)
      if (preErr) {
        const g = resolveGrant(action.target)
        if (
          g &&
          !closed &&
          !g.revoked &&
          g.generation === generation &&
          !action.preAborted &&
          !g.write
        ) {
          reachedStates.add('attenuated-write-denied')
        }
        if (action.target.kind === 'foreign') {
          reachedStates.add('foreign-grant-denied')
        }
        steps.push({
          actionKind: action.kind,
          outcome: preErr,
          midflightPending: null,
          snapshot: snap(),
          inspect: insp(),
        })
        continue
      }

      const midAborted = applyMidflight(
        action.midflight,
        action.target,
        'write',
      )
      const postErr = checkGrant(
        action.target,
        'write',
        action.preAborted || midAborted,
      )
      if (postErr) {
        steps.push({
          actionKind: action.kind,
          outcome: postErr,
          midflightPending: 1,
          snapshot: snap(),
          inspect: insp(),
        })
        continue
      }

      if (expRev !== String(revision)) {
        reachedStates.add('cas-conflict')
        steps.push({
          actionKind: action.kind,
          outcome: {
            ok: false,
            errorType: 'DocumentOperationError',
            failure: {
              kind: 'conflict',
              value: { revision: String(revision), source },
            },
          },
          midflightPending: 1,
          snapshot: snap(),
          inspect: insp(),
        })
        continue
      }

      source = nextText
      revision++
      reachedStates.add('cas-commit')
      steps.push({
        actionKind: action.kind,
        outcome: { ok: true, snapshot: snap() },
        midflightPending: 1,
        snapshot: snap(),
        inspect: insp(),
      })
      continue
    }

    // concurrent-write: both writers start against the current revision,
    // wait in beforeOperation, then resume in deterministic firstToResume order.
    const startRev = String(revision)
    const errA = checkGrant(action.targetA, 'write', false)
    const errB = checkGrant(action.targetB, 'write', false)
    const pendingInFlight = (errA ? 0 : 1) + (errB ? 0 : 1)

    const outcomes: [OpOutcome, OpOutcome] = [
      errA ?? { ok: true, snapshot: snap() },
      errB ?? { ok: true, snapshot: snap() },
    ]
    const order: readonly (0 | 1)[] =
      action.firstToResume === 0 ? [0, 1] : [1, 0]
    const sources: readonly [string, string] = [
      `race-A-${action.tagA}`,
      `race-B-${action.tagB}`,
    ]
    const preErrors: readonly [OpOutcome | null, OpOutcome | null] = [
      errA,
      errB,
    ]
    const targets: readonly [GrantTarget, GrantTarget] = [
      action.targetA,
      action.targetB,
    ]

    if (!errA && !errB) {
      reachedStates.add('concurrent-cas-race')
    }

    for (const idx of order) {
      if (preErrors[idx]) {
        outcomes[idx] = preErrors[idx]!
        continue
      }
      const postErr = checkGrant(targets[idx], 'write', false)
      if (postErr) {
        outcomes[idx] = postErr
        continue
      }
      if (startRev !== String(revision)) {
        outcomes[idx] = {
          ok: false,
          errorType: 'DocumentOperationError',
          failure: {
            kind: 'conflict',
            value: { revision: String(revision), source },
          },
        }
      } else {
        source = sources[idx]
        revision++
        outcomes[idx] = { ok: true, snapshot: snap() }
      }
    }

    steps.push({
      actionKind: action.kind,
      outcome: outcomes,
      midflightPending: pendingInFlight > 0 ? pendingInFlight : null,
      snapshot: snap(),
      inspect: insp(),
    })
  }

  return { initOutcome: { ok: true }, steps, states: [...reachedStates] }
}

// ---------------------------------------------------------------------------
// Arbitraries for Property 1 (all reversible without .map)
// ---------------------------------------------------------------------------

const principalArb = fc.constantFrom<Principal>('alice', 'bob')

const grantTargetArb: fc.Arbitrary<GrantTarget> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('issued' as const),
      index: fc.integer({ min: 0, max: 5 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('foreign' as const) }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('forged' as const) }),
  },
)

const midflightArb = fc.constantFrom<Midflight>(
  'none',
  'cancel',
  'revoke',
  'generation',
  'dispose',
  'deny-policy',
)

const invalidIssueVariantArb = fc.constantFrom<InvalidIssueVariant>(
  'null',
  'array',
  'class',
  'symbol-key',
  'extra-key',
  'missing-key',
  'getter',
  'empty-principal',
  'long-principal',
  'non-string-principal',
  'bad-read',
  'bad-write',
)

const lifecycleActionArb: fc.Arbitrary<LifecycleAction> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('issue' as const),
      principal: principalArb,
      read: fc.boolean(),
      write: fc.boolean(),
      nullProto: fc.boolean(),
      exact256: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('issue-invalid' as const),
      variant: invalidIssueVariantArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('revoke' as const),
      target: grantTargetArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant('advance-generation' as const) }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('set-policy' as const),
      principal: principalArb,
      op: fc.constantFrom<'read' | 'write'>('read', 'write'),
      allowed: fc.boolean(),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('read' as const),
      target: grantTargetArb,
      preAborted: fc.boolean(),
      midflight: midflightArb,
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant('write' as const),
      target: grantTargetArb,
      expectedRevision: fc.constantFrom<
        'current' | 'stale' | 'oversized-utf8' | 'oversized-len'
      >('current', 'stale', 'oversized-utf8', 'oversized-len'),
      nextSource: fc.constantFrom<
        'short' | 'utf8-ok' | 'oversized-utf8' | 'oversized-len'
      >('short', 'utf8-ok', 'oversized-utf8', 'oversized-len'),
      tag: fc.integer({ min: 0, max: 99 }),
      preAborted: fc.boolean(),
      midflight: midflightArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('concurrent-write' as const),
      targetA: grantTargetArb,
      targetB: grantTargetArb,
      firstToResume: fc.constantFrom<0 | 1>(0, 1),
      tagA: fc.integer({ min: 0, max: 99 }),
      tagB: fc.integer({ min: 0, max: 99 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('dispose' as const) }),
  },
)

const lifecycleHistoryArb: fc.Arbitrary<LifecycleHistory> = fc.record({
  initialSource: fc.string({ unit: 'binary', maxLength: 16 }),
  initialSourceOversized: fc.boolean(),
  initialPolicy: fc.record({
    aliceRead: fc.boolean(),
    aliceWrite: fc.boolean(),
    bobRead: fc.boolean(),
    bobWrite: fc.boolean(),
  }),
  actions: fc.array(lifecycleActionArb, { minLength: 1, maxLength: 14 }),
})

// ---------------------------------------------------------------------------
// Driver helpers for Property 1
// ---------------------------------------------------------------------------

function normalizeError(error: unknown): OpOutcome {
  if (error instanceof DocumentOperationError) {
    const f = error.failure as unknown as Record<string, unknown> | undefined
    if (f && f.kind === 'conflict') {
      const val = f.value as Record<string, unknown> | undefined
      if (
        val &&
        typeof val.revision === 'string' &&
        typeof val.source === 'string'
      ) {
        return {
          ok: false,
          errorType: 'DocumentOperationError',
          failure: {
            kind: 'conflict',
            value: { revision: val.revision, source: val.source },
          },
        }
      }
      return {
        ok: false,
        errorType: 'DocumentOperationError',
        failure: { kind: 'conflict', malformed: true },
      }
    }
    if (f && f.kind === 'invalid-source' && typeof f.value === 'string') {
      return {
        ok: false,
        errorType: 'DocumentOperationError',
        failure: { kind: 'invalid-source', value: f.value },
      }
    }
    if (
      f &&
      (f.kind === 'denied' || f.kind === 'revoked' || f.kind === 'cancelled')
    ) {
      return {
        ok: false,
        errorType: 'DocumentOperationError',
        failure: { kind: f.kind },
      }
    }
    return {
      ok: false,
      errorType: 'DocumentOperationError',
      failure: { kind: String(f?.kind), malformed: true },
    }
  }
  if (error instanceof TypeError) {
    return { ok: false, errorType: 'TypeError', message: error.message }
  }
  return {
    ok: false,
    errorType: 'UnexpectedError',
    message: error instanceof Error ? error.message : String(error),
  }
}

function buildInvalidIssuePayload(
  variant: InvalidIssueVariant,
  onGetterTouch: () => void,
): unknown {
  class Box {
    principal = 'alice'
    read = true
    write = true
  }
  switch (variant) {
    case 'null':
      return null
    case 'array':
      return ['alice', true, true]
    case 'class':
      return new Box()
    case 'symbol-key': {
      const obj: Record<PropertyKey, unknown> = {
        principal: 'alice',
        read: true,
        write: true,
      }
      obj[Symbol('extra')] = 1
      return obj
    }
    case 'extra-key':
      return { principal: 'alice', read: true, write: true, extra: 1 }
    case 'missing-key':
      return { principal: 'alice', read: true }
    case 'getter':
      return {
        get principal() {
          onGetterTouch()
          return 'alice'
        },
        read: true,
        write: true,
      }
    case 'empty-principal':
      return { principal: '', read: true, write: true }
    case 'long-principal':
      return { principal: 'a'.repeat(257), read: true, write: true }
    case 'non-string-principal':
      return { principal: 42, read: true, write: true }
    case 'bad-read':
      return { principal: 'alice', read: 'yes', write: true }
    case 'bad-write':
      return { principal: 'alice', read: true, write: 1 }
  }
}

async function runLifecycleDriver(
  history: LifecycleHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const policy: Record<Principal, { read: boolean; write: boolean }> = {
    alice: {
      read: history.initialPolicy.aliceRead,
      write: history.initialPolicy.aliceWrite,
    },
    bob: {
      read: history.initialPolicy.bobRead,
      write: history.initialPolicy.bobWrite,
    },
  }

  let beforeHook:
    | ((op: 'read' | 'write', signal: AbortSignal) => Promise<void>)
    | undefined

  let foreignOwner: DocumentOwner | undefined
  let foreignGrant: DocumentGrant | undefined
  const forgedGrant = {} as unknown as DocumentGrant

  let owner: DocumentOwner | undefined
  const initSource = history.initialSourceOversized
    ? 'x'.repeat(MODEL_SOURCE_BYTES + 1)
    : history.initialSource

  try {
    owner = createDocumentOwner({
      source: initSource,
      authorize: (principal, op) => {
        const key: Principal | null = principal.startsWith('alice')
          ? 'alice'
          : principal.startsWith('bob')
            ? 'bob'
            : null
        return key ? policy[key][op] : false
      },
      beforeOperation: async (op, signal) => {
        await beforeHook?.(op, signal)
      },
    })
  } catch (err) {
    observe('init', normalizeError(err))
    return
  }

  if (!owner || typeof owner !== 'object') {
    observe('init', { ok: false, malformed: true })
    return
  }

  if (history.initialSourceOversized) {
    observe('init', { ok: true })
    try {
      owner.dispose?.()
    } catch {
      // cleanup best-effort on mutated owner
    }
    return
  }

  observe('init', { ok: true })

  try {
    foreignOwner = createDocumentOwner({
      source: 'foreign',
      authorize: () => true,
    })
    if (foreignOwner && typeof foreignOwner.issue === 'function') {
      foreignGrant = foreignOwner.issue({
        principal: 'alice',
        read: true,
        write: true,
      })
    }
  } catch {
    // If mutated issue() throws here, foreignGrant stays undefined and step observations will catch it.
  }

  const grants: Array<{ grant: DocumentGrant; principal: Principal }> = []

  const pickGrant = (target: GrantTarget): DocumentGrant => {
    if (target.kind === 'foreign') return foreignGrant ?? forgedGrant
    if (target.kind === 'forged') return forgedGrant
    if (grants.length === 0) return forgedGrant
    return grants[target.index % grants.length]!.grant
  }

  const pickPrincipal = (target: GrantTarget): Principal | null => {
    if (target.kind !== 'issued' || grants.length === 0) return null
    return grants[target.index % grants.length]!.principal
  }

  const observeSnap = (): unknown => {
    try {
      const s = owner!.snapshot
      if (!s || typeof s !== 'object') return { malformed: true, value: s }
      return {
        revision: s.revision,
        source: s.source,
        frozen: Object.isFrozen(s),
      }
    } catch (err) {
      return normalizeError(err)
    }
  }

  const observeInspect = (): unknown => {
    try {
      if (typeof owner!.inspect !== 'function') {
        return { malformed: true, missing: 'inspect' }
      }
      return owner!.inspect()
    } catch (err) {
      return normalizeError(err)
    }
  }

  try {
    for (let i = 0; i < history.actions.length; i++) {
      const action = history.actions[i]!
      beforeHook = undefined

      if (action.kind === 'issue') {
        const principalStr = action.exact256
          ? action.principal.padEnd(256, '_')
          : action.principal
        const rights = action.nullProto
          ? (Object.assign(Object.create(null), {
              principal: principalStr,
              read: action.read,
              write: action.write,
            }) as { principal: string; read: boolean; write: boolean })
          : {
              principal: principalStr,
              read: action.read,
              write: action.write,
            }
        let outcome: unknown
        try {
          const g = owner.issue(rights)
          grants.push({ grant: g, principal: action.principal })
          outcome = {
            ok: true,
            grantOpaque:
              g != null &&
              typeof g === 'object' &&
              Object.isFrozen(g) &&
              Object.getPrototypeOf(g) === null &&
              Reflect.ownKeys(g).length === 0,
          }
        } catch (err) {
          outcome = normalizeError(err)
        }
        observe(`step-${i}`, {
          actionKind: action.kind,
          outcome,
          midflightPending: null,
          snapshot: observeSnap(),
          inspect: observeInspect(),
        })
        continue
      }

      if (action.kind === 'issue-invalid') {
        let getterTouched = false
        const payload = buildInvalidIssuePayload(action.variant, () => {
          getterTouched = true
        })
        let outcome: unknown
        try {
          owner.issue(payload as never)
          outcome = { ok: true, getterTouched }
        } catch (err) {
          const norm = normalizeError(err)
          outcome = { ...norm, getterTouched }
        }
        observe(`step-${i}`, {
          actionKind: action.kind,
          outcome,
          midflightPending: null,
          snapshot: observeSnap(),
          inspect: observeInspect(),
        })
        continue
      }

      if (action.kind === 'revoke') {
        let outcome: unknown
        try {
          owner.revoke(pickGrant(action.target))
          outcome = { ok: true }
        } catch (err) {
          outcome = normalizeError(err)
        }
        observe(`step-${i}`, {
          actionKind: action.kind,
          outcome,
          midflightPending: null,
          snapshot: observeSnap(),
          inspect: observeInspect(),
        })
        continue
      }

      if (action.kind === 'advance-generation') {
        let outcome: unknown = { ok: true }
        try {
          owner.advanceGeneration()
        } catch (err) {
          outcome = normalizeError(err)
        }
        observe(`step-${i}`, {
          actionKind: action.kind,
          outcome,
          midflightPending: null,
          snapshot: observeSnap(),
          inspect: observeInspect(),
        })
        continue
      }

      if (action.kind === 'set-policy') {
        policy[action.principal][action.op] = action.allowed
        observe(`step-${i}`, {
          actionKind: action.kind,
          outcome: { ok: true },
          midflightPending: null,
          snapshot: observeSnap(),
          inspect: observeInspect(),
        })
        continue
      }

      if (action.kind === 'dispose') {
        let outcome: unknown = { ok: true }
        try {
          owner.dispose()
        } catch (err) {
          outcome = normalizeError(err)
        }
        observe(`step-${i}`, {
          actionKind: action.kind,
          outcome,
          midflightPending: null,
          snapshot: observeSnap(),
          inspect: observeInspect(),
        })
        continue
      }

      if (action.kind === 'read') {
        const controller = new AbortController()
        if (action.preAborted) controller.abort()
        let midflightPending: number | null = null
        const targetGrant = pickGrant(action.target)
        const principal = pickPrincipal(action.target)
        beforeHook = async () => {
          midflightPending =
            typeof owner!.inspect === 'function'
              ? owner!.inspect().pendingOperations
              : -1
          if (action.midflight === 'cancel') controller.abort()
          else if (action.midflight === 'revoke') owner!.revoke(targetGrant)
          else if (action.midflight === 'generation') owner!.advanceGeneration()
          else if (action.midflight === 'dispose') owner!.dispose()
          else if (action.midflight === 'deny-policy' && principal) {
            policy[principal].read = false
          }
          await Promise.resolve()
        }
        let outcome: unknown
        try {
          const snap = await owner.read(targetGrant, controller.signal)
          outcome =
            snap && typeof snap === 'object'
              ? {
                  ok: true,
                  snapshot: {
                    revision: snap.revision,
                    source: snap.source,
                    frozen: Object.isFrozen(snap),
                  },
                }
              : { ok: true, malformed: true, value: snap }
        } catch (err) {
          outcome = normalizeError(err)
        }
        observe(`step-${i}`, {
          actionKind: action.kind,
          outcome,
          midflightPending,
          snapshot: observeSnap(),
          inspect: observeInspect(),
        })
        continue
      }

      if (action.kind === 'write') {
        const controller = new AbortController()
        if (action.preAborted) controller.abort()
        let midflightPending: number | null = null
        const targetGrant = pickGrant(action.target)
        const principal = pickPrincipal(action.target)
        const currentRev = owner.snapshot?.revision ?? '0'
        const expRev =
          action.expectedRevision === 'current'
            ? currentRev
            : action.expectedRevision === 'stale'
              ? `stale-${Number(currentRev) + 1}`
              : action.expectedRevision === 'oversized-utf8'
                ? 'é'.repeat(65)
                : 'r'.repeat(MODEL_REVISION_BYTES + 1)
        const nextText =
          action.nextSource === 'short'
            ? `v-${action.tag}`
            : action.nextSource === 'utf8-ok'
              ? `é-${action.tag}`
              : action.nextSource === 'oversized-utf8'
                ? '€'.repeat(349_526)
                : 'x'.repeat(MODEL_SOURCE_BYTES + 1)

        beforeHook = async () => {
          midflightPending =
            typeof owner!.inspect === 'function'
              ? owner!.inspect().pendingOperations
              : -1
          if (action.midflight === 'cancel') controller.abort()
          else if (action.midflight === 'revoke') owner!.revoke(targetGrant)
          else if (action.midflight === 'generation') owner!.advanceGeneration()
          else if (action.midflight === 'dispose') owner!.dispose()
          else if (action.midflight === 'deny-policy' && principal) {
            policy[principal].write = false
          }
          await Promise.resolve()
        }
        let outcome: unknown
        try {
          const snap = await owner.write(
            targetGrant,
            expRev,
            nextText,
            controller.signal,
          )
          outcome =
            snap && typeof snap === 'object'
              ? {
                  ok: true,
                  snapshot: {
                    revision: snap.revision,
                    source: snap.source,
                    frozen: Object.isFrozen(snap),
                  },
                }
              : { ok: true, malformed: true, value: snap }
        } catch (err) {
          outcome = normalizeError(err)
        }
        observe(`step-${i}`, {
          actionKind: action.kind,
          outcome,
          midflightPending,
          snapshot: observeSnap(),
          inspect: observeInspect(),
        })
        continue
      }

      // concurrent-write: deterministic barrier via two deferreds
      const startRev = owner.snapshot?.revision ?? '0'
      const resolvers: Array<() => void> = []
      let maxPending: number | null = null
      beforeHook = async () => {
        const cur =
          typeof owner!.inspect === 'function'
            ? owner!.inspect().pendingOperations
            : -1
        maxPending = maxPending === null ? cur : Math.max(maxPending, cur)
        await new Promise<void>((resolve) => {
          resolvers.push(resolve)
        })
      }
      const cA = new AbortController()
      const cB = new AbortController()
      const pA = owner.write(
        pickGrant(action.targetA),
        startRev,
        `race-A-${action.tagA}`,
        cA.signal,
      )
      const pB = owner.write(
        pickGrant(action.targetB),
        startRev,
        `race-B-${action.tagB}`,
        cB.signal,
      )
      await Promise.resolve()
      if (resolvers.length === 2) {
        if (action.firstToResume === 0) {
          resolvers[0]!()
          await Promise.resolve()
          resolvers[1]!()
        } else {
          resolvers[1]!()
          await Promise.resolve()
          resolvers[0]!()
        }
      } else {
        for (const r of resolvers) r()
      }
      const settled = await Promise.allSettled([pA, pB])
      const formatSettled = (r: PromiseSettledResult<{ revision: string; source: string }>): unknown =>
        r.status === 'fulfilled'
          ? r.value && typeof r.value === 'object'
            ? {
                ok: true,
                snapshot: {
                  revision: r.value.revision,
                  source: r.value.source,
                  frozen: Object.isFrozen(r.value),
                },
              }
            : { ok: true, malformed: true, value: r.value }
          : normalizeError(r.reason)
      const outcomes = [formatSettled(settled[0]), formatSettled(settled[1])]
      observe(`step-${i}`, {
        actionKind: action.kind,
        outcome: outcomes,
        midflightPending: maxPending,
        snapshot: observeSnap(),
        inspect: observeInspect(),
      })
    }
  } finally {
    try {
      owner?.dispose?.()
    } catch {
      // best-effort cleanup
    }
    try {
      foreignOwner?.dispose?.()
    } catch {
      // best-effort cleanup
    }
  }
}

const lifecycleLawName = 'nominal grant, revocation, and serialized CAS'

function checkLifecycle(
  _history: LifecycleHistory,
  observations: readonly Observation[],
  expected: ReturnType<typeof runLifecycleModel>,
): Verdict {
  const initObs = observations.find((o) => o.checkpoint === 'init')
  const initVerdict = differs(
    'init',
    lifecycleLawName,
    initObs?.value,
    expected.initOutcome,
    'owner initialization outcome differs from owed outcome',
  )
  if (initVerdict) return initVerdict

  const stepObs = observations.filter((o) => o.checkpoint.startsWith('step-'))
  for (let i = 0; i < stepObs.length; i++) {
    const exp = expected.steps[i]
    const obs = stepObs[i]!
    if (!exp) {
      return (
        differs(
          obs.checkpoint,
          lifecycleLawName,
          obs.value,
          undefined,
          `unexpected extra step at ${obs.checkpoint}`,
        ) ?? pass
      )
    }
    const actualVal = obs.value as StepExpectation
    const verdict =
      differs(
        obs.checkpoint,
        lifecycleLawName,
        actualVal.outcome,
        exp.outcome,
        `step outcome differs at ${obs.checkpoint} (${exp.actionKind})`,
      ) ??
      differs(
        obs.checkpoint,
        lifecycleLawName,
        actualVal.midflightPending,
        exp.midflightPending,
        `midflight pendingOperations differs at ${obs.checkpoint}`,
      ) ??
      differs(
        obs.checkpoint,
        lifecycleLawName,
        actualVal.snapshot,
        exp.snapshot,
        `document snapshot/revision differs at ${obs.checkpoint}`,
      ) ??
      differs(
        obs.checkpoint,
        lifecycleLawName,
        actualVal.inspect,
        exp.inspect,
        `owner inspect counters differ at ${obs.checkpoint}`,
      )
    if (verdict) return verdict
  }
  return (
    differs(
      'trace-length',
      lifecycleLawName,
      stepObs.length,
      expected.steps.length,
      'observed step count differs from plan length',
    ) ?? pass
  )
}

oracleProperty({
  id: 'document-owner-lifecycle',
  owns: ['src/documents.ts#createDocumentOwner'],
  law: {
    statement:
      'For every sequence of grant issuance, revocation, generation advance, policy change, read, write, concurrent CAS race, and disposal, every outcome, snapshot, and inspection counter matches the independent nominal-grant CAS model.',
    authority:
      'packages/component-polyengine/src/documents.ts TSDoc and packages/component-polyengine/test/documents.test.ts',
    limits:
      'beforeOperation throwing non-cancellation storage errors is not modeled; generated initial sources exclude unpaired UTF-16 surrogates.',
  },
  histories: {
    arbitrary: lifecycleHistoryArb,
    runs: 40,
    fixedSeeds: [20261205],
    states: [
      'read-success',
      'cas-commit',
      'cas-conflict',
      'concurrent-cas-race',
      'midflight-cancel',
      'midflight-revoke',
      'midflight-generation',
      'midflight-dispose',
      'midflight-policy-flip',
      'foreign-grant-denied',
      'attenuated-write-denied',
      'invalid-grant-rejected',
      'dispose-idempotent',
      'invalid-initial-source',
    ],
    constructed: [
      {
        name: 'cas-commit-and-conflict',
        enters: ['read-success', 'cas-commit', 'cas-conflict'],
        build: (base): LifecycleHistory => ({
          initialSource: base.initialSource,
          initialSourceOversized: false,
          initialPolicy: {
            aliceRead: true,
            aliceWrite: true,
            bobRead: true,
            bobWrite: true,
          },
          actions: [
            {
              kind: 'issue',
              principal: 'alice',
              read: true,
              write: true,
              nullProto: false,
              exact256: true,
            },
            {
              kind: 'write',
              target: { kind: 'issued', index: 0 },
              expectedRevision: 'current',
              nextSource: 'short',
              tag: 1,
              preAborted: false,
              midflight: 'none',
            },
            {
              kind: 'read',
              target: { kind: 'issued', index: 0 },
              preAborted: false,
              midflight: 'none',
            },
            {
              kind: 'write',
              target: { kind: 'issued', index: 0 },
              expectedRevision: 'stale',
              nextSource: 'utf8-ok',
              tag: 2,
              preAborted: false,
              midflight: 'none',
            },
          ],
        }),
      },
      {
        name: 'concurrent-two-writer-race',
        enters: ['concurrent-cas-race'],
        build: (base): LifecycleHistory => ({
          initialSource: base.initialSource,
          initialSourceOversized: false,
          initialPolicy: {
            aliceRead: true,
            aliceWrite: true,
            bobRead: true,
            bobWrite: true,
          },
          actions: [
            {
              kind: 'issue',
              principal: 'alice',
              read: true,
              write: true,
              nullProto: false,
              exact256: false,
            },
            {
              kind: 'issue',
              principal: 'bob',
              read: true,
              write: true,
              nullProto: true,
              exact256: false,
            },
            {
              kind: 'concurrent-write',
              targetA: { kind: 'issued', index: 0 },
              targetB: { kind: 'issued', index: 1 },
              firstToResume: 1,
              tagA: 10,
              tagB: 20,
            },
          ],
        }),
      },
      {
        name: 'midflight-cancel-revoke-generation-policy-dispose',
        enters: [
          'midflight-cancel',
          'midflight-revoke',
          'midflight-generation',
          'midflight-policy-flip',
          'midflight-dispose',
          'dispose-idempotent',
        ],
        build: (base): LifecycleHistory => ({
          initialSource: base.initialSource,
          initialSourceOversized: false,
          initialPolicy: {
            aliceRead: true,
            aliceWrite: true,
            bobRead: true,
            bobWrite: true,
          },
          actions: [
            {
              kind: 'issue',
              principal: 'alice',
              read: true,
              write: true,
              nullProto: false,
              exact256: false,
            },
            {
              kind: 'write',
              target: { kind: 'issued', index: 0 },
              expectedRevision: 'current',
              nextSource: 'short',
              tag: 1,
              preAborted: false,
              midflight: 'cancel',
            },
            {
              kind: 'write',
              target: { kind: 'issued', index: 0 },
              expectedRevision: 'current',
              nextSource: 'short',
              tag: 2,
              preAborted: false,
              midflight: 'revoke',
            },
            {
              kind: 'issue',
              principal: 'alice',
              read: true,
              write: true,
              nullProto: false,
              exact256: false,
            },
            {
              kind: 'read',
              target: { kind: 'issued', index: 1 },
              preAborted: false,
              midflight: 'generation',
            },
            {
              kind: 'issue',
              principal: 'bob',
              read: true,
              write: true,
              nullProto: false,
              exact256: false,
            },
            {
              kind: 'write',
              target: { kind: 'issued', index: 2 },
              expectedRevision: 'current',
              nextSource: 'short',
              tag: 3,
              preAborted: false,
              midflight: 'deny-policy',
            },
            {
              kind: 'issue',
              principal: 'alice',
              read: true,
              write: true,
              nullProto: false,
              exact256: false,
            },
            {
              kind: 'write',
              target: { kind: 'issued', index: 3 },
              expectedRevision: 'current',
              nextSource: 'short',
              tag: 4,
              preAborted: false,
              midflight: 'dispose',
            },
            { kind: 'dispose' },
          ],
        }),
      },
      {
        name: 'foreign-attenuated-and-invalid-grants',
        enters: [
          'foreign-grant-denied',
          'attenuated-write-denied',
          'invalid-grant-rejected',
        ],
        build: (base): LifecycleHistory => ({
          initialSource: base.initialSource,
          initialSourceOversized: false,
          initialPolicy: {
            aliceRead: true,
            aliceWrite: true,
            bobRead: true,
            bobWrite: true,
          },
          actions: [
            {
              kind: 'issue',
              principal: 'alice',
              read: true,
              write: false,
              nullProto: false,
              exact256: false,
            },
            {
              kind: 'write',
              target: { kind: 'issued', index: 0 },
              expectedRevision: 'current',
              nextSource: 'short',
              tag: 1,
              preAborted: false,
              midflight: 'none',
            },
            { kind: 'revoke', target: { kind: 'foreign' } },
            { kind: 'issue-invalid', variant: 'null' },
            { kind: 'issue-invalid', variant: 'missing-key' },
            { kind: 'issue-invalid', variant: 'getter' },
            { kind: 'issue-invalid', variant: 'extra-key' },
            { kind: 'issue-invalid', variant: 'long-principal' },
          ],
        }),
      },
      {
        name: 'rejects-oversized-initial-source',
        enters: ['invalid-initial-source'],
        build: (base): LifecycleHistory => ({
          initialSource: base.initialSource,
          initialSourceOversized: true,
          initialPolicy: {
            aliceRead: true,
            aliceWrite: true,
            bobRead: true,
            bobWrite: true,
          },
          actions: [{ kind: 'dispose' }],
        }),
      },
    ],
  },
  model: (history) => runLifecycleModel(history),
  reached: (_history, _trace, expected) => expected.states,
  driver: runLifecycleDriver,
  check: checkLifecycle,
  calibrations: [
    {
      name: 'rejects wrong CAS revision after commit',
      law: lifecycleLawName,
      difference: 'revision',
      history: { constructed: 'cas-commit-and-conflict' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'step-1'
            ? {
                ...obs,
                value: {
                  ...(obs.value as Record<string, unknown>),
                  snapshot: { revision: '999', source: 'v-1', frozen: true },
                },
              }
            : obs,
        ),
    },
    {
      name: 'rejects midflight revoked write falsely succeeding',
      law: lifecycleLawName,
      difference: 'outcome',
      history: {
        constructed: 'midflight-cancel-revoke-generation-policy-dispose',
      },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'step-2'
            ? {
                ...obs,
                value: {
                  ...(obs.value as Record<string, unknown>),
                  outcome: {
                    ok: true,
                    snapshot: { revision: '1', source: 'v-2', frozen: true },
                  },
                },
              }
            : obs,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// Property 2: WIT boundary UTF-8 byte budgets and failure payload validation
// ---------------------------------------------------------------------------

type BudgetCase =
  | {
      readonly fn: 'checkSource'
      readonly inputKind:
        | 'exact-ascii'
        | 'over-ascii'
        | 'exact-utf8-2b'
        | 'over-utf8-3b'
        | 'non-string'
    }
  | {
      readonly fn: 'checkDocumentResult'
      readonly inputKind:
        | 'exact-ascii'
        | 'over-ascii'
        | 'over-utf8-3b'
        | 'non-string'
    }
  | {
      readonly fn: 'checkExpectedRevision'
      readonly inputKind:
        | 'exact-ascii'
        | 'over-ascii'
        | 'exact-utf8-2b'
        | 'over-utf8-2b'
        | 'non-string'
    }
  | {
      readonly fn: 'checkDocumentFailure'
      readonly variant:
        | 'unit-denied'
        | 'unit-revoked'
        | 'unit-cancelled'
        | 'unit-unavailable'
        | 'unit-with-value'
        | 'invalid-source-exact'
        | 'invalid-source-over-ascii'
        | 'invalid-source-over-utf8'
        | 'invalid-source-non-string'
        | 'invalid-source-missing-value'
        | 'conflict-valid'
        | 'conflict-null-proto'
        | 'conflict-bad-revision'
        | 'conflict-bad-source'
        | 'conflict-extra-key'
        | 'unknown-kind'
        | 'non-object'
        | 'null'
        | 'array'
        | 'class'
        | 'symbol-key'
        | 'non-enumerable'
        | 'getter'
        | 'extra-key'
    }

interface BudgetResult {
  readonly accepted: boolean
  readonly errorType:
    | 'none'
    | 'DocumentOperationError'
    | 'Error'
  readonly failureKind: string | null
  readonly getterTouched: boolean
}

function modelBudgetCase(c: BudgetCase): BudgetResult {
  if (c.fn === 'checkSource') {
    const valid =
      c.inputKind === 'exact-ascii' || c.inputKind === 'exact-utf8-2b'
    return valid
      ? {
          accepted: true,
          errorType: 'none',
          failureKind: null,
          getterTouched: false,
        }
      : {
          accepted: false,
          errorType: 'DocumentOperationError',
          failureKind: 'invalid-source',
          getterTouched: false,
        }
  }
  if (c.fn === 'checkDocumentResult') {
    const valid = c.inputKind === 'exact-ascii'
    return valid
      ? {
          accepted: true,
          errorType: 'none',
          failureKind: null,
          getterTouched: false,
        }
      : {
          accepted: false,
          errorType: 'Error',
          failureKind: null,
          getterTouched: false,
        }
  }
  if (c.fn === 'checkExpectedRevision') {
    const valid =
      c.inputKind === 'exact-ascii' || c.inputKind === 'exact-utf8-2b'
    return valid
      ? {
          accepted: true,
          errorType: 'none',
          failureKind: null,
          getterTouched: false,
        }
      : {
          accepted: false,
          errorType: 'DocumentOperationError',
          failureKind: 'invalid-source',
          getterTouched: false,
        }
  }
  // checkDocumentFailure
  const valid =
    c.variant === 'unit-denied' ||
    c.variant === 'unit-revoked' ||
    c.variant === 'unit-cancelled' ||
    c.variant === 'unit-unavailable' ||
    c.variant === 'invalid-source-exact' ||
    c.variant === 'conflict-valid' ||
    c.variant === 'conflict-null-proto'
  return valid
    ? {
        accepted: true,
        errorType: 'none',
        failureKind: null,
        getterTouched: false,
      }
    : {
        accepted: false,
        errorType: 'Error',
        failureKind: null,
        getterTouched: false,
      }
}

const budgetCases: readonly BudgetCase[] = [
  { fn: 'checkSource', inputKind: 'exact-ascii' },
  { fn: 'checkSource', inputKind: 'over-ascii' },
  { fn: 'checkSource', inputKind: 'exact-utf8-2b' },
  { fn: 'checkSource', inputKind: 'over-utf8-3b' },
  { fn: 'checkSource', inputKind: 'non-string' },
  { fn: 'checkDocumentResult', inputKind: 'exact-ascii' },
  { fn: 'checkDocumentResult', inputKind: 'over-ascii' },
  { fn: 'checkDocumentResult', inputKind: 'over-utf8-3b' },
  { fn: 'checkDocumentResult', inputKind: 'non-string' },
  { fn: 'checkExpectedRevision', inputKind: 'exact-ascii' },
  { fn: 'checkExpectedRevision', inputKind: 'over-ascii' },
  { fn: 'checkExpectedRevision', inputKind: 'exact-utf8-2b' },
  { fn: 'checkExpectedRevision', inputKind: 'over-utf8-2b' },
  { fn: 'checkExpectedRevision', inputKind: 'non-string' },
  { fn: 'checkDocumentFailure', variant: 'unit-denied' },
  { fn: 'checkDocumentFailure', variant: 'unit-revoked' },
  { fn: 'checkDocumentFailure', variant: 'unit-cancelled' },
  { fn: 'checkDocumentFailure', variant: 'unit-unavailable' },
  { fn: 'checkDocumentFailure', variant: 'unit-with-value' },
  { fn: 'checkDocumentFailure', variant: 'invalid-source-exact' },
  { fn: 'checkDocumentFailure', variant: 'invalid-source-over-ascii' },
  { fn: 'checkDocumentFailure', variant: 'invalid-source-over-utf8' },
  { fn: 'checkDocumentFailure', variant: 'invalid-source-non-string' },
  { fn: 'checkDocumentFailure', variant: 'invalid-source-missing-value' },
  { fn: 'checkDocumentFailure', variant: 'conflict-valid' },
  { fn: 'checkDocumentFailure', variant: 'conflict-null-proto' },
  { fn: 'checkDocumentFailure', variant: 'conflict-bad-revision' },
  { fn: 'checkDocumentFailure', variant: 'conflict-bad-source' },
  { fn: 'checkDocumentFailure', variant: 'conflict-extra-key' },
  { fn: 'checkDocumentFailure', variant: 'unknown-kind' },
  { fn: 'checkDocumentFailure', variant: 'non-object' },
  { fn: 'checkDocumentFailure', variant: 'null' },
  { fn: 'checkDocumentFailure', variant: 'array' },
  { fn: 'checkDocumentFailure', variant: 'class' },
  { fn: 'checkDocumentFailure', variant: 'symbol-key' },
  { fn: 'checkDocumentFailure', variant: 'non-enumerable' },
  { fn: 'checkDocumentFailure', variant: 'getter' },
  { fn: 'checkDocumentFailure', variant: 'extra-key' },
]

function runBudgetDriver(
  c: BudgetCase,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  let getterTouched = false
  const runCheck = (fn: () => void): BudgetResult => {
    try {
      fn()
      return {
        accepted: true,
        errorType: 'none',
        failureKind: null,
        getterTouched,
      }
    } catch (err) {
      if (err instanceof DocumentOperationError) {
        return {
          accepted: false,
          errorType: 'DocumentOperationError',
          failureKind: err.failure.kind,
          getterTouched,
        }
      }
      if (err instanceof Error) {
        return {
          accepted: false,
          errorType: 'Error',
          failureKind: null,
          getterTouched,
        }
      }
      throw err
    }
  }

  let result: BudgetResult
  if (c.fn === 'checkSource') {
    const input =
      c.inputKind === 'exact-ascii'
        ? 'a'.repeat(MODEL_SOURCE_BYTES)
        : c.inputKind === 'over-ascii'
          ? 'a'.repeat(MODEL_SOURCE_BYTES + 1)
          : c.inputKind === 'exact-utf8-2b'
            ? 'é'.repeat(MODEL_SOURCE_BYTES / 2)
            : c.inputKind === 'over-utf8-3b'
              ? '€'.repeat(Math.floor(MODEL_SOURCE_BYTES / 3) + 1)
              : 123
    result = runCheck(() => checkSource(input))
  } else if (c.fn === 'checkDocumentResult') {
    const input =
      c.inputKind === 'exact-ascii'
        ? 'a'.repeat(MODEL_RESULT_BYTES)
        : c.inputKind === 'over-ascii'
          ? 'a'.repeat(MODEL_RESULT_BYTES + 1)
          : c.inputKind === 'over-utf8-3b'
            ? '€'.repeat(Math.floor(MODEL_RESULT_BYTES / 3) + 1)
            : 123
    result = runCheck(() => checkDocumentResult(input))
  } else if (c.fn === 'checkExpectedRevision') {
    const input =
      c.inputKind === 'exact-ascii'
        ? 'r'.repeat(MODEL_REVISION_BYTES)
        : c.inputKind === 'over-ascii'
          ? 'r'.repeat(MODEL_REVISION_BYTES + 1)
          : c.inputKind === 'exact-utf8-2b'
            ? 'é'.repeat(MODEL_REVISION_BYTES / 2)
            : c.inputKind === 'over-utf8-2b'
              ? 'é'.repeat(MODEL_REVISION_BYTES / 2 + 1)
              : {}
    result = runCheck(() => checkExpectedRevision(input))
  } else {
    class CustomFailure {
      kind = 'denied'
    }
    let payload: unknown
    switch (c.variant) {
      case 'unit-denied':
        payload = { kind: 'denied' }
        break
      case 'unit-revoked':
        payload = { kind: 'revoked' }
        break
      case 'unit-cancelled':
        payload = { kind: 'cancelled' }
        break
      case 'unit-unavailable':
        payload = { kind: 'unavailable' }
        break
      case 'unit-with-value':
        payload = { kind: 'denied', value: undefined }
        break
      case 'invalid-source-exact':
        payload = {
          kind: 'invalid-source',
          value: 'e'.repeat(MODEL_INVALID_SOURCE_BYTES),
        }
        break
      case 'invalid-source-over-ascii':
        payload = {
          kind: 'invalid-source',
          value: 'e'.repeat(MODEL_INVALID_SOURCE_BYTES + 1),
        }
        break
      case 'invalid-source-over-utf8':
        payload = {
          kind: 'invalid-source',
          value: 'é'.repeat(MODEL_INVALID_SOURCE_BYTES / 2 + 1),
        }
        break
      case 'invalid-source-non-string':
        payload = { kind: 'invalid-source', value: 42 }
        break
      case 'invalid-source-missing-value':
        payload = { kind: 'invalid-source' }
        break
      case 'conflict-valid':
        payload = {
          kind: 'conflict',
          value: { revision: '1', source: 'ok' },
        }
        break
      case 'conflict-null-proto': {
        const inner = Object.assign(Object.create(null), {
          revision: '1',
          source: 'ok',
        })
        payload = Object.assign(Object.create(null), {
          kind: 'conflict',
          value: inner,
        })
        break
      }
      case 'conflict-bad-revision':
        payload = {
          kind: 'conflict',
          value: { revision: 'é'.repeat(65), source: 'ok' },
        }
        break
      case 'conflict-bad-source':
        payload = {
          kind: 'conflict',
          value: { revision: '1', source: 'x'.repeat(MODEL_SOURCE_BYTES + 1) },
        }
        break
      case 'conflict-extra-key':
        payload = {
          kind: 'conflict',
          value: { revision: '1', source: 'ok', extra: true },
        }
        break
      case 'unknown-kind':
        payload = { kind: 'other' }
        break
      case 'non-object':
        payload = 'denied'
        break
      case 'null':
        payload = null
        break
      case 'array':
        payload = ['denied']
        break
      case 'class':
        payload = new CustomFailure()
        break
      case 'symbol-key': {
        const obj: Record<PropertyKey, unknown> = { kind: 'denied' }
        obj[Symbol('s')] = 1
        payload = obj
        break
      }
      case 'non-enumerable': {
        const obj = { kind: 'denied' }
        Object.defineProperty(obj, 'value', {
          value: 'hidden',
          enumerable: false,
        })
        payload = obj
        break
      }
      case 'getter':
        payload = {
          get kind() {
            getterTouched = true
            return 'denied'
          },
        }
        break
      case 'extra-key':
        payload = { kind: 'denied', extra: 1 }
        break
    }
    result = runCheck(() => checkDocumentFailure(payload))
  }

  observe('result', result)
}

const budgetLawName = 'UTF-8 byte budgets and strict WIT failure payload shape'

oracleProperty<BudgetCase, BudgetResult>({
  id: 'document-boundary-budgets',
  owns: [
    'src/documents.ts#checkSource',
    'src/documents.ts#checkDocumentResult',
    'src/documents.ts#checkExpectedRevision',
    'src/documents.ts#checkDocumentFailure',
  ],
  work: { ratio: 1.01 },
  law: {
    statement:
      'For every candidate source, result, expected revision, and failure payload, the boundary validators accept iff the UTF-8 byte budget and strict plain-record WIT shape hold without invoking accessors.',
    authority:
      'packages/component-polyengine/src/documents.ts TSDoc and packages/component-polyengine/test/documents.test.ts',
    limits:
      'Unpaired UTF-16 surrogates are excluded because TextEncoder replaces them with U+FFFD rather than rejecting.',
  },
  histories: {
    enumerated: budgetCases,
    states: ['accepted', 'rejected'],
  },
  label: (c) =>
    c.fn === 'checkDocumentFailure'
      ? `${c.fn}:${c.variant}`
      : `${c.fn}:${c.inputKind}`,
  model: (c) => modelBudgetCase(c),
  reached: (_c, _trace, expected) => [
    expected.accepted ? 'accepted' : 'rejected',
  ],
  driver: runBudgetDriver,
  check: (_c, observations, expected) =>
    differs(
      'result',
      budgetLawName,
      observations[0]?.value,
      expected,
      'boundary validation accepted/error result differs from owed result',
    ) ?? pass,
  calibrations: [
    {
      name: 'rejects accepting oversized UTF-8 source',
      law: budgetLawName,
      difference: 'accepted',
      history: { enumerated: 3 },
      corrupt: (trace) =>
        trace.map((obs) => ({
          ...obs,
          value: {
            accepted: true,
            errorType: 'none',
            failureKind: null,
            getterTouched: false,
          },
        })),
    },
    {
      name: 'rejects accepting failure payload with accessor getter',
      law: budgetLawName,
      difference: 'accepted',
      history: { enumerated: 36 },
      corrupt: (trace) =>
        trace.map((obs) => ({
          ...obs,
          value: {
            accepted: true,
            errorType: 'none',
            failureKind: null,
            getterTouched: false,
          },
        })),
    },
  ],
})
