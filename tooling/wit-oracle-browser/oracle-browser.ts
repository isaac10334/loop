/** Browser Web Worker black-box WIT-boundary oracle runner (`LK-51`). */
import {
  createDocumentOwner,
  createPolyengineSession,
  DocumentOperationError,
  type ComponentArtifact,
  type DocumentFailure,
  type DocumentGrant,
  type DocumentOwner,
  type DocumentSnapshot,
  type PolyengineSession,
} from "@loop-kit/component-polyengine";

const SOURCE_BYTE_BUDGET = 1024 * 1024;
const ORACLE_RECEIPT_SCHEMA_VERSION = 1;
const DOCUMENT_TOOL_PROFILE = "loop:document-tool@0.1.0";

const LAW_RETURN_VALUE = "return-value-matches-reference";
const LAW_HOST_STORAGE = "host-storage-matches-reference";
const LAW_HOST_CALL_BUDGET = "host-call-budget";
const LAW_RESOURCE_ACCOUNTING = "resource-accounting-zero-leak";
const LAW_TRAP_CONTAINMENT = "trap-containment";

const ALL_LAWS = [
  LAW_RETURN_VALUE,
  LAW_HOST_STORAGE,
  LAW_HOST_CALL_BUDGET,
  LAW_RESOURCE_ACCOUNTING,
  LAW_TRAP_CONTAINMENT,
] as const;

const REQUIRED_REACH_STATES = [
  "ok_replace_changed",
  "ok_replace_noop",
  "ok_replace_unicode",
  "denied_viewer_write",
  "denied_no_read",
  "revoked_permanent",
  "revoked_stale_generation",
  "revoked_midflight",
  "conflict_midflight_cas",
  "cancelled_before_call",
  "invalid_source_output_budget",
] as const;

const TOKENS = ["alpha", "beta", "gamma", "delta", "hello", "world", "loop", "café"] as const;
const MASK64 = (1n << 64n) - 1n;

class SplitMix64 {
  private state: bigint;
  constructor(seed: bigint) {
    this.state = seed & MASK64;
  }
  nextU64(): bigint {
    this.state = (this.state + 0x9e3779b97f4a7c15n) & MASK64;
    let z = this.state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
    return (z ^ (z >> 31n)) & MASK64;
  }
  nextUsize(bound: number): number {
    if (bound <= 1) return 0;
    return Number(this.nextU64() % BigInt(bound));
  }
}

type Rights = { read: boolean; write: boolean };
const EDITOR: Rights = { read: true, write: true };
const VIEWER: Rights = { read: true, write: false };
const NONE_RIGHTS: Rights = { read: false, write: false };

type OracleOp =
  | { kind: "replace-text"; from: string; to: string }
  | { kind: "attenuate-rights"; rights: Rights; useStaleLease: boolean; from: string; to: string }
  | { kind: "midflight-cas-conflict"; from: string; to: string; externalSource: string }
  | { kind: "midflight-revoke"; from: string; to: string }
  | { kind: "midflight-generation-replace"; from: string; to: string }
  | { kind: "pre-cancelled-call"; from: string; to: string }
  | { kind: "output-budget-exceeded" }
  | { kind: "permanent-revoke"; from: string; to: string };

function opLabel(op: OracleOp): string {
  if (op.kind === "attenuate-rights") {
    return op.useStaleLease ? "attenuate-rights-stale-lease" : "attenuate-rights-fresh-lease";
  }
  return op.kind;
}

type ExpectedOutcome =
  | { tag: "ok"; value: string }
  | { tag: "err"; failure: DocumentFailure }
  | { tag: "runtime-cancelled" };

type ObservedOutcome =
  | { tag: "ok"; value: string }
  | { tag: "err"; failure: DocumentFailure }
  | { tag: "runtime-cancelled" }
  | { tag: "trapped"; message: string };

interface ExpectedStep {
  outcome: ExpectedOutcome;
  expectedSnapshot: DocumentSnapshot;
  maxReads: number;
  maxWrites: number;
  reachState: (typeof REQUIRED_REACH_STATES)[number];
}

interface StepObservation {
  outcome: ObservedOutcome;
  postSnapshot: DocumentSnapshot;
  hostReads: number;
  hostWrites: number;
  postDropWorkers: number;
  postDropPending: number;
}

const utf8Len = (s: string) => new TextEncoder().encode(s).byteLength;

function rustReplaceAll(source: string, from: string, to: string): string {
  if (from === "") {
    return to + [...source].join(to) + to;
  }
  return source.split(from).join(to);
}

class ReferenceModel {
  revision = 0;
  source: string;
  rights: Rights = EDITOR;
  revoked = false;
  generation = 1;

  constructor(initialSource: string) {
    this.source = initialSource;
  }

  snapshot(): DocumentSnapshot {
    return { revision: String(this.revision), source: this.source };
  }

  step(op: OracleOp): ExpectedStep {
    switch (op.kind) {
      case "replace-text":
        return this.evalReplace(op.from, op.to);
      case "attenuate-rights":
        this.generation += 1;
        this.rights = op.rights;
        if (op.useStaleLease) {
          return {
            outcome: { tag: "err", failure: { kind: "revoked" } },
            expectedSnapshot: this.snapshot(),
            maxReads: 1,
            maxWrites: 0,
            reachState: "revoked_stale_generation",
          };
        }
        return this.evalReplace(op.from, op.to);
      case "midflight-cas-conflict":
        if (this.revoked) {
          return {
            outcome: { tag: "err", failure: { kind: "revoked" } },
            expectedSnapshot: this.snapshot(),
            maxReads: 1,
            maxWrites: 0,
            reachState: "revoked_permanent",
          };
        }
        if (!this.rights.read) {
          return {
            outcome: { tag: "err", failure: { kind: "denied" } },
            expectedSnapshot: this.snapshot(),
            maxReads: 1,
            maxWrites: 0,
            reachState: "denied_no_read",
          };
        }
        this.revision += 1;
        this.source = op.externalSource;
        const latest = this.snapshot();
        if (!this.rights.write) {
          return {
            outcome: { tag: "err", failure: { kind: "denied" } },
            expectedSnapshot: latest,
            maxReads: 1,
            maxWrites: 1,
            reachState: "denied_viewer_write",
          };
        }
        return {
          outcome: { tag: "err", failure: { kind: "conflict", value: latest } },
          expectedSnapshot: latest,
          maxReads: 1,
          maxWrites: 1,
          reachState: "conflict_midflight_cas",
        };
      case "midflight-revoke":
        if (this.revoked) {
          return {
            outcome: { tag: "err", failure: { kind: "revoked" } },
            expectedSnapshot: this.snapshot(),
            maxReads: 1,
            maxWrites: 0,
            reachState: "revoked_permanent",
          };
        }
        if (!this.rights.read) {
          return {
            outcome: { tag: "err", failure: { kind: "denied" } },
            expectedSnapshot: this.snapshot(),
            maxReads: 1,
            maxWrites: 0,
            reachState: "denied_no_read",
          };
        }
        this.revoked = true;
        return {
          outcome: { tag: "err", failure: { kind: "revoked" } },
          expectedSnapshot: this.snapshot(),
          maxReads: 1,
          maxWrites: 1,
          reachState: "revoked_midflight",
        };
      case "midflight-generation-replace":
        if (this.revoked) {
          return {
            outcome: { tag: "err", failure: { kind: "revoked" } },
            expectedSnapshot: this.snapshot(),
            maxReads: 1,
            maxWrites: 0,
            reachState: "revoked_permanent",
          };
        }
        if (!this.rights.read) {
          return {
            outcome: { tag: "err", failure: { kind: "denied" } },
            expectedSnapshot: this.snapshot(),
            maxReads: 1,
            maxWrites: 0,
            reachState: "denied_no_read",
          };
        }
        this.generation += 1;
        return {
          outcome: { tag: "err", failure: { kind: "revoked" } },
          expectedSnapshot: this.snapshot(),
          maxReads: 1,
          maxWrites: 1,
          reachState: "revoked_stale_generation",
        };
      case "pre-cancelled-call":
        return {
          outcome: { tag: "runtime-cancelled" },
          expectedSnapshot: this.snapshot(),
          maxReads: 0,
          maxWrites: 0,
          reachState: "cancelled_before_call",
        };
      case "output-budget-exceeded":
        if (this.revoked) {
          return {
            outcome: { tag: "err", failure: { kind: "revoked" } },
            expectedSnapshot: this.snapshot(),
            maxReads: 1,
            maxWrites: 0,
            reachState: "revoked_permanent",
          };
        }
        if (!this.rights.read) {
          return {
            outcome: { tag: "err", failure: { kind: "denied" } },
            expectedSnapshot: this.snapshot(),
            maxReads: 1,
            maxWrites: 0,
            reachState: "denied_no_read",
          };
        }
        return {
          outcome: { tag: "err", failure: { kind: "invalid-source", value: "" } },
          expectedSnapshot: this.snapshot(),
          maxReads: 1,
          maxWrites: 0,
          reachState: "invalid_source_output_budget",
        };
      case "permanent-revoke":
        this.revoked = true;
        return {
          outcome: { tag: "err", failure: { kind: "revoked" } },
          expectedSnapshot: this.snapshot(),
          maxReads: 1,
          maxWrites: 0,
          reachState: "revoked_permanent",
        };
    }
  }

  private evalReplace(from: string, to: string): ExpectedStep {
    if (this.revoked) {
      return {
        outcome: { tag: "err", failure: { kind: "revoked" } },
        expectedSnapshot: this.snapshot(),
        maxReads: 1,
        maxWrites: 0,
        reachState: "revoked_permanent",
      };
    }
    if (!this.rights.read) {
      return {
        outcome: { tag: "err", failure: { kind: "denied" } },
        expectedSnapshot: this.snapshot(),
        maxReads: 1,
        maxWrites: 0,
        reachState: "denied_no_read",
      };
    }
    const replaced = rustReplaceAll(this.source, from, to);
    if (utf8Len(replaced) > SOURCE_BYTE_BUDGET) {
      return {
        outcome: { tag: "err", failure: { kind: "invalid-source", value: "" } },
        expectedSnapshot: this.snapshot(),
        maxReads: 1,
        maxWrites: 0,
        reachState: "invalid_source_output_budget",
      };
    }
    if (!this.rights.write) {
      return {
        outcome: { tag: "err", failure: { kind: "denied" } },
        expectedSnapshot: this.snapshot(),
        maxReads: 1,
        maxWrites: 1,
        reachState: "denied_viewer_write",
      };
    }
    const changed = replaced !== this.source;
    const isAscii = (s: string) => /^[\x00-\x7f]*$/.test(s);
    const hasUnicode = !isAscii(from) || !isAscii(to) || !isAscii(replaced);
    this.revision += 1;
    this.source = replaced;
    const reachState = hasUnicode
      ? "ok_replace_unicode"
      : changed
        ? "ok_replace_changed"
        : "ok_replace_noop";
    return {
      outcome: { tag: "ok", value: `revision=${this.revision};source=${this.source}` },
      expectedSnapshot: this.snapshot(),
      maxReads: 1,
      maxWrites: 1,
      reachState,
    };
  }
}

function generateSequence(rng: SplitMix64, seqIdx: number, steps: number): [string, OracleOp[]] {
  const initial = `${TOKENS[rng.nextUsize(TOKENS.length)]} ${TOKENS[rng.nextUsize(TOKENS.length)]} hello world`;
  if (seqIdx === 0) {
    const ops: OracleOp[] = [
      { kind: "replace-text", from: "hello", to: `seed-${rng.nextU64() % 1000n}` },
      { kind: "replace-text", from: "nonexistent-needle", to: "ignored" },
      { kind: "replace-text", from: "world", to: "wörld-🚀" },
      { kind: "attenuate-rights", rights: VIEWER, useStaleLease: false, from: "wörld-🚀", to: "forbidden" },
      { kind: "attenuate-rights", rights: NONE_RIGHTS, useStaleLease: false, from: "a", to: "b" },
      { kind: "attenuate-rights", rights: EDITOR, useStaleLease: true, from: "a", to: "b" },
      { kind: "midflight-cas-conflict", from: "wörld-🚀", to: "stale-write", externalSource: `external-cas-${rng.nextU64() % 1000n}` },
      { kind: "output-budget-exceeded" },
      { kind: "pre-cancelled-call", from: "external", to: "never" },
      { kind: "midflight-generation-replace", from: "external", to: "stale-gen" },
      { kind: "midflight-revoke", from: "external", to: "revoked-write" },
      { kind: "permanent-revoke", from: "external", to: "after-revoke" },
    ];
    while (ops.length < steps) {
      ops.push({
        kind: "replace-text",
        from: TOKENS[rng.nextUsize(TOKENS.length)]!,
        to: TOKENS[rng.nextUsize(TOKENS.length)]!,
      });
    }
    return [initial, ops];
  }
  const ops: OracleOp[] = [];
  for (let i = 0; i < steps; i++) {
    const pick = rng.nextUsize(100);
    const from = TOKENS[rng.nextUsize(TOKENS.length)]!;
    const to = TOKENS[rng.nextUsize(TOKENS.length)]!;
    if (pick <= 34) ops.push({ kind: "replace-text", from, to });
    else if (pick <= 44) ops.push({ kind: "replace-text", from: "world", to: `λ-${rng.nextU64() % 100n}` });
    else if (pick <= 54) ops.push({ kind: "attenuate-rights", rights: VIEWER, useStaleLease: false, from, to });
    else if (pick <= 62) ops.push({ kind: "attenuate-rights", rights: EDITOR, useStaleLease: false, from, to });
    else if (pick <= 70) ops.push({ kind: "attenuate-rights", rights: EDITOR, useStaleLease: true, from, to });
    else if (pick <= 79) ops.push({ kind: "midflight-cas-conflict", from, to, externalSource: `ext-${rng.nextU64() % 1000n} world` });
    else if (pick <= 86) ops.push({ kind: "pre-cancelled-call", from, to });
    else if (pick <= 91) ops.push({ kind: "midflight-generation-replace", from, to });
    else if (pick <= 95) ops.push({ kind: "output-budget-exceeded" });
    else ops.push({ kind: "permanent-revoke", from, to });
  }
  return [initial, ops];
}

function failuresEqual(a: DocumentFailure, b: DocumentFailure): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "invalid-source" && b.kind === "invalid-source") return true;
  if (a.kind === "conflict" && b.kind === "conflict") {
    return a.value.revision === b.value.revision && a.value.source === b.value.source;
  }
  return true;
}

function judgeStep(
  expected: ExpectedStep,
  observed: StepObservation,
): { law: (typeof ALL_LAWS)[number]; expected: string; actual: string } | null {
  if (observed.outcome.tag === "trapped") {
    return {
      law: LAW_TRAP_CONTAINMENT,
      expected: JSON.stringify(expected.outcome),
      actual: `Trapped(${observed.outcome.message})`,
    };
  }
  const outcomeMatches =
    (expected.outcome.tag === "ok" &&
      observed.outcome.tag === "ok" &&
      expected.outcome.value === observed.outcome.value) ||
    (expected.outcome.tag === "err" &&
      observed.outcome.tag === "err" &&
      failuresEqual(expected.outcome.failure, observed.outcome.failure)) ||
    (expected.outcome.tag === "runtime-cancelled" && observed.outcome.tag === "runtime-cancelled");

  if (!outcomeMatches) {
    return {
      law: LAW_RETURN_VALUE,
      expected: JSON.stringify(expected.outcome),
      actual: JSON.stringify(observed.outcome),
    };
  }
  if (
    observed.postSnapshot.revision !== expected.expectedSnapshot.revision ||
    observed.postSnapshot.source !== expected.expectedSnapshot.source
  ) {
    return {
      law: LAW_HOST_STORAGE,
      expected: JSON.stringify(expected.expectedSnapshot),
      actual: JSON.stringify(observed.postSnapshot),
    };
  }
  if (observed.hostReads > expected.maxReads || observed.hostWrites > expected.maxWrites) {
    return {
      law: LAW_HOST_CALL_BUDGET,
      expected: `reads<=${expected.maxReads}, writes<=${expected.maxWrites}`,
      actual: `reads=${observed.hostReads}, writes=${observed.hostWrites}`,
    };
  }
  if (observed.postDropWorkers !== 0 || observed.postDropPending !== 0) {
    return {
      law: LAW_RESOURCE_ACCOUNTING,
      expected: "workers=0, pending=0",
      actual: `workers=${observed.postDropWorkers}, pending=${observed.postDropPending}`,
    };
  }
  return null;
}

interface ComponentInput {
  artifact: ComponentArtifact;
  bytes: string;
  translation: { plan: unknown; adapters: [string, number[]][] };
}

const decodeBase64 = (b64: string) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

async function runSequenceOnComponent(
  input: ComponentInput,
  initialSource: string,
  ops: OracleOp[],
  callTimeoutMs: number,
  onStep: (stepIdx: number, op: OracleOp, expected: ExpectedStep, observed: StepObservation) => boolean | void,
) {
  const bytes = decodeBase64(input.bytes);
  const translation = {
    plan: input.translation.plan,
    adapters: new Map(input.translation.adapters.map(([k, v]) => [k, new Uint8Array(v)])),
  } as never;

  const model = new ReferenceModel(initialSource);
  let reads = 0;
  let writes = 0;
  let postReadHook: (() => Promise<void>) | null = null;
  const baseOwner: DocumentOwner = createDocumentOwner({
    source: initialSource,
    authorize: p => p === "oracle-principal",
    beforeOperation: async operation => {
      if (operation === "read") reads++;
      else writes++;
    },
  });
  const owner: DocumentOwner = {
    get snapshot() {
      return baseOwner.snapshot;
    },
    inspect: () => baseOwner.inspect(),
    issue: rights => baseOwner.issue(rights),
    revoke: g => baseOwner.revoke(g),
    advanceGeneration: () => baseOwner.advanceGeneration(),
    async read(g, s) {
      const snap = await baseOwner.read(g, s);
      if (postReadHook) {
        const fn = postReadHook;
        postReadHook = null;
        await fn();
      }
      return snap;
    },
    write: (g, rev, src, s) => baseOwner.write(g, rev, src, s),
    dispose: () => baseOwner.dispose(),
  };

  let activeGrant: DocumentGrant = owner.issue({ principal: "oracle-principal", read: true, write: true });
  let externalGrant: DocumentGrant = owner.issue({ principal: "oracle-principal", read: true, write: true });
  let liveSession: PolyengineSession | null = await createPolyengineSession({
    workerUrl: new URL("./worker.js", location.href),
    componentBytes: bytes,
    translation,
    artifact: input.artifact,
    document: { owner, grant: activeGrant },
    callTimeoutMs,
  });

  const makeSession = async (g: DocumentGrant, signal?: AbortSignal) =>
    createPolyengineSession({
      workerUrl: new URL("./worker.js", location.href),
      componentBytes: bytes,
      translation,
      artifact: input.artifact,
      document: { owner, grant: g },
      callTimeoutMs,
      signal,
    });

  const invoke = async (
    session: PolyengineSession,
    from: string,
    to: string,
    preAborted = false,
  ): Promise<ObservedOutcome> => {
    try {
      const value = await session.replaceText(from, to);
      return { tag: "ok", value };
    } catch (err) {
      if (err instanceof DocumentOperationError) {
        return { tag: "err", failure: err.failure };
      }
      const msg = String(err);
      if (
        preAborted ||
        msg.toLowerCase().includes("abort") ||
        msg.toLowerCase().includes("cancel")
      ) {
        return { tag: "runtime-cancelled" };
      }
      return { tag: "trapped", message: msg };
    }
  };

  try {
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!;
      const expected = model.step(op);
      reads = 0;
      writes = 0;
      postReadHook = null;

      let outcome: ObservedOutcome;
      let postDropWorkers = 0;
      let postDropPending = 0;

      if (op.kind === "pre-cancelled-call") {
        const controller = new AbortController();
        const tempSession = await makeSession(activeGrant, controller.signal);
        controller.abort(new Error("pre-cancelled"));
        outcome = await invoke(tempSession, op.from, op.to, true);
        await tempSession.dispose();
        const inspected = tempSession.inspect();
        postDropWorkers = inspected.workers;
        postDropPending = inspected.pendingHostCalls;
      } else {
        let from = "";
        let to = "";
        let refreshAfterStale = false;

        if (op.kind === "replace-text") {
          from = op.from;
          to = op.to;
        } else if (op.kind === "attenuate-rights") {
          owner.advanceGeneration();
          if (op.useStaleLease) {
            from = op.from;
            to = op.to;
            refreshAfterStale = true;
          } else {
            if (liveSession) {
              await liveSession.dispose();
              liveSession = null;
            }
            if (!model.revoked) {
              activeGrant = owner.issue({ principal: "oracle-principal", ...op.rights });
              externalGrant = owner.issue({ principal: "oracle-principal", read: true, write: true });
              liveSession = await makeSession(activeGrant);
            }
            from = op.from;
            to = op.to;
          }
        } else if (op.kind === "midflight-cas-conflict") {
          from = op.from;
          to = op.to;
          if (!model.revoked && model.rights.read) {
            const extSource = op.externalSource;
            postReadHook = async () => {
              const cur = owner.snapshot;
              writes--; // undo the count from externalGrant's own beforeOperation
              await owner.write(externalGrant, cur.revision, extSource, new AbortController().signal);
            };
          }
        } else if (op.kind === "midflight-revoke") {
          from = op.from;
          to = op.to;
          if (model.rights.read) {
            postReadHook = async () => {
              owner.revoke(activeGrant);
            };
          }
        } else if (op.kind === "midflight-generation-replace") {
          from = op.from;
          to = op.to;
          if (!model.revoked && model.rights.read) {
            postReadHook = async () => {
              owner.advanceGeneration();
            };
            refreshAfterStale = true;
          }
        } else if (op.kind === "output-budget-exceeded") {
          const copies = Math.max(2, [...owner.snapshot.source].length + 1);
          const chunk = Math.min(SOURCE_BYTE_BUDGET, Math.floor(SOURCE_BYTE_BUDGET / copies) + 64);
          from = "";
          to = "Z".repeat(chunk);
        } else if (op.kind === "permanent-revoke") {
          from = op.from;
          to = op.to;
          try {
            owner.revoke(activeGrant);
          } catch {
            // Already revoked or stale.
          }
        }

        if (!liveSession) {
          outcome = { tag: "trapped", message: "no live session" };
        } else {
          outcome = await invoke(liveSession, from, to);
        }

        if (refreshAfterStale || outcome.tag === "trapped") {
          if (liveSession) {
            await liveSession.dispose();
            const inspected = liveSession.inspect();
            postDropWorkers = inspected.workers;
            postDropPending = inspected.pendingHostCalls;
            liveSession = null;
          }
          if (!model.revoked) {
            activeGrant = owner.issue({ principal: "oracle-principal", ...model.rights });
            externalGrant = owner.issue({ principal: "oracle-principal", read: true, write: true });
            liveSession = await makeSession(activeGrant);
          }
        }
      }

      const observed: StepObservation = {
        outcome,
        postSnapshot: owner.snapshot,
        hostReads: reads,
        hostWrites: writes,
        postDropWorkers,
        postDropPending,
      };
      const stop = onStep(i, op, expected, observed);
      if (stop === true) break;
    }
  } finally {
    if (liveSession) {
      await liveSession.dispose();
    }
    owner.dispose();
  }
}

async function runBrowserOracle(params: { seed: number; sequences: number; stepsPerSequence: number }) {
  const data = (await (await fetch("./components.json")).json()) as Record<string, ComponentInput>;
  const candidate = data.document!;
  const rng = new SplitMix64(BigInt(params.seed));

  const lawStats: Record<string, { checks: number; failures: number }> = Object.fromEntries(
    ALL_LAWS.map(law => [law, { checks: 0, failures: 0 }]),
  );
  const reach: Record<string, number> = Object.fromEntries(
    REQUIRED_REACH_STATES.map(state => [state, 0]),
  );
  const summary = {
    sequencesRun: 0,
    totalSteps: 0,
    failedSteps: 0,
    maxFuelObserved: 0,
    totalFuelObserved: 0,
    totalHostReads: 0,
    totalHostWrites: 0,
  };
  const failures: Array<{
    sequence: number;
    step: number;
    operation: string;
    law: string;
    expected: string;
    actual: string;
  }> = [];

  let sampleOk: [ExpectedStep, StepObservation] | null = null;
  let sampleConflict: [ExpectedStep, StepObservation] | null = null;

  for (let seq = 0; seq < params.sequences; seq++) {
    const [initial, ops] = generateSequence(rng, seq, params.stepsPerSequence);
    await runSequenceOnComponent(candidate, initial, ops, 5000, (stepIdx, op, expected, observed) => {
      summary.totalSteps++;
      summary.totalHostReads += observed.hostReads;
      summary.totalHostWrites += observed.hostWrites;
      reach[expected.reachState] = (reach[expected.reachState] ?? 0) + 1;
      for (const law of ALL_LAWS) lawStats[law]!.checks++;

      if (!sampleOk && expected.outcome.tag === "ok" && observed.outcome.tag === "ok") {
        sampleOk = [expected, observed];
      }
      if (
        !sampleConflict &&
        expected.outcome.tag === "err" &&
        expected.outcome.failure.kind === "conflict" &&
        observed.outcome.tag === "err" &&
        observed.outcome.failure.kind === "conflict"
      ) {
        sampleConflict = [expected, observed];
      }

      const violation = judgeStep(expected, observed);
      if (violation) {
        summary.failedSteps++;
        lawStats[violation.law]!.failures++;
        if (failures.length < 32) {
          failures.push({
            sequence: seq,
            step: stepIdx,
            operation: opLabel(op),
            law: violation.law,
            expected: violation.expected,
            actual: violation.actual,
          });
        }
      }
    });
    summary.sequencesRun++;
  }

  // Built-in injected-fault calibrations
  const calibrations: Array<{
    id: string;
    kind: string;
    artifactSha256?: string;
    caught: boolean;
    firstViolatedLaw?: string;
    detail: string;
  }> = [];

  const [okExp, okObs] = sampleOk!;
  const [confExp, confObs] = sampleConflict!;
  const faultCases: Array<[string, string, ExpectedStep, StepObservation]> = [
    [
      "corrupt-return-format",
      LAW_RETURN_VALUE,
      okExp,
      { ...okObs, outcome: { tag: "ok", value: `corrupted;${okObs.outcome.tag === "ok" ? okObs.outcome.value : ""}` } },
    ],
    [
      "swallow-conflict-as-denied",
      LAW_RETURN_VALUE,
      confExp,
      { ...confObs, outcome: { tag: "err", failure: { kind: "denied" } } },
    ],
    [
      "drop-write-mutation",
      LAW_HOST_STORAGE,
      okExp,
      { ...okObs, postSnapshot: { ...okObs.postSnapshot, source: "uncommitted-stale-source" } },
    ],
    [
      "extra-host-call",
      LAW_HOST_CALL_BUDGET,
      okExp,
      { ...okObs, hostWrites: okExp.maxWrites + 1 },
    ],
    [
      "leaked-worker-resource",
      LAW_RESOURCE_ACCOUNTING,
      okExp,
      { ...okObs, postDropWorkers: 1 },
    ],
  ];

  for (const [id, expectedLaw, exp, obs] of faultCases) {
    const v = judgeStep(exp, obs);
    calibrations.push({
      id,
      kind: "injected-fault",
      caught: v !== null && v.law === expectedLaw,
      firstViolatedLaw: v?.law,
      detail: v ? `expected ${v.expected}, observed ${v.actual}` : "injected fault was NOT caught",
    });
  }

  // Real broken Wasm Component calibrations in Chrome Worker!
  for (const [id, key, timeoutMs] of [
    ["guest-v2", "changed", 5000],
    ["runaway", "runaway", 600],
    ["budget", "budget", 5000],
  ] as const) {
    const broken = data[key];
    if (!broken) continue;
    const calRng = new SplitMix64(BigInt(params.seed));
    const [init, ops] = generateSequence(calRng, 0, 4);
    let caught = false;
    let firstViolatedLaw: string | undefined;
    let detail = "broken calibration component passed unexpectedly";
    await runSequenceOnComponent(broken, init, ops, timeoutMs, (_idx, op, exp, obs) => {
      const v = judgeStep(exp, obs);
      if (v) {
        const contained = obs.postDropWorkers === 0 && obs.postDropPending === 0;
        caught = contained;
        firstViolatedLaw = v.law;
        detail = `caught on ${opLabel(op)}: expected ${v.expected}, observed ${v.actual} (workers=${obs.postDropWorkers}, pending=${obs.postDropPending})`;
        return true;
      }
      return false;
    });
    calibrations.push({
      id,
      kind: "broken-component",
      artifactSha256: broken.artifact.sha256,
      caught,
      firstViolatedLaw,
      detail,
    });
  }

  const missingReachStates = REQUIRED_REACH_STATES.filter(s => (reach[s] ?? 0) === 0);
  const allCalibrationsCaught = calibrations.every(c => c.caught);
  const passed = summary.failedSteps === 0 && missingReachStates.length === 0 && allCalibrationsCaught;

  return {
    schemaVersion: ORACLE_RECEIPT_SCHEMA_VERSION,
    runner: "loop-wit-oracle",
    host: "browser-worker-polyengine",
    profile: DOCUMENT_TOOL_PROFILE,
    seed: params.seed,
    artifact: {
      path: "target/document-tool/loop_document_guest.wasm",
      sha256: candidate.artifact.sha256,
      bytes: decodeBase64(candidate.bytes).byteLength,
    },
    config: {
      seed: params.seed,
      sequences: params.sequences,
      stepsPerSequence: params.stepsPerSequence,
      maxFuelPerCall: 0,
    },
    passed,
    summary,
    laws: ALL_LAWS.map(law => ({
      law,
      checks: lawStats[law]!.checks,
      failures: lawStats[law]!.failures,
    })),
    reach,
    missingReachStates,
    calibrations,
    failures,
  };
}

(globalThis as unknown as { witOracle: { run: typeof runBrowserOracle } }).witOracle = {
  run: runBrowserOracle,
};
