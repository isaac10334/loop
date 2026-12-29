/** Host-issued nominal document grants. Identity/diagnostics alone cannot mint a grant. */
export interface DocumentSnapshot { readonly revision: string; readonly source: string }
export type DocumentFailure = { readonly kind: "denied" | "revoked" | "cancelled" | "unavailable" } | { readonly kind: "invalid-source"; readonly value: string } | { readonly kind: "conflict"; readonly value: DocumentSnapshot };
export class DocumentOperationError extends Error {
  constructor(readonly failure: DocumentFailure) { super(failure.kind); }
}
function fail(kind: "denied" | "revoked" | "cancelled"): never { throw new DocumentOperationError({ kind }); }
const encoder = new TextEncoder(), SOURCE_BYTES = 1048576, RESULT_BYTES = SOURCE_BYTES + 256;
/** Bound UTF-8 bytes before sending to an engine or committing to storage. */
export function checkSource(source: unknown): asserts source is string {
  if (typeof source !== "string" || source.length > SOURCE_BYTES || encoder.encode(source).byteLength > SOURCE_BYTES) throw new DocumentOperationError({ kind: "invalid-source", value: "Source exceeds 1MiB UTF-8" });
}
/** Match native's source-plus-metadata output budget without allowing extra source bytes. */
export function checkDocumentResult(result: unknown): asserts result is string {
  if (typeof result !== "string" || result.length > RESULT_BYTES || encoder.encode(result).byteLength > RESULT_BYTES) throw new Error("Component result budget/type violation");
}
/** Keep invalid revision strings out of cross-worker messages as well as storage. */
export function checkExpectedRevision(revision: unknown): asserts revision is string {
  if (typeof revision !== "string" || revision.length > 128 || encoder.encode(revision).byteLength > 128) throw new DocumentOperationError({ kind: "invalid-source", value: "Invalid expected revision" });
}
/** Validate the bounded WIT failure variant before forwarding it across a trust boundary. */
export function checkDocumentFailure(failure: unknown): asserts failure is DocumentFailure {
  const invalid = (): never => { throw new Error("Invalid Component failure payload"); };
  const record = (value: unknown, allowed: readonly string[]): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid();
    const descriptors = Object.getOwnPropertyDescriptors(value), keys = Reflect.ownKeys(descriptors);
    if (keys.some(key => typeof key !== "string" || !allowed.includes(key) || !descriptors[key]!.enumerable || !("value" in descriptors[key]!))) invalid();
    return Object.fromEntries(keys.map(key => [key, descriptors[key as string]!.value]));
  };
  try {
    const parsed = record(failure, ["kind", "value"]), kind = parsed.kind;
    if (kind === "denied" || kind === "revoked" || kind === "cancelled" || kind === "unavailable") { if (Object.hasOwn(parsed, "value")) invalid(); return; }
    if (kind === "invalid-source") { if (typeof parsed.value !== "string" || parsed.value.length > 65536 || encoder.encode(parsed.value).byteLength > 65536) invalid(); return; }
    if (kind === "conflict") { const snapshot = record(parsed.value, ["revision", "source"]); checkExpectedRevision(snapshot.revision); checkSource(snapshot.source); return; }
    invalid();
  } catch { invalid(); }
}
interface Rights { readonly principal: string; readonly read: boolean; readonly write: boolean }
/** Host-only bounds. Expires at the specified performance.now() timestamp. */
export interface DocumentScope extends Rights {
  readonly epoch: string;
  readonly expiresAt: number;
  /** Remaining delegation depth, 0 through 32. */
  readonly depth: number;
}
interface Ticket extends Rights {
  readonly generation: number;
  readonly scope?: DocumentScope;
  readonly parent?: Ticket;
  readonly revoked: AbortController;
  timer?: ReturnType<typeof setTimeout>;
}
declare const nominal: unique symbol;
/** Opaque host ticket, never serialized to a guest or reconstructed from JSON. */
export interface DocumentGrant { readonly [nominal]: true }
export interface DocumentOwner {
  readonly snapshot: DocumentSnapshot;
  inspect(): { readonly closed: boolean; readonly generation: number; readonly liveGrants: number; readonly pendingOperations: number };
  /** New grant bound to current owner generation and named principal; policy rechecks every operation. */
  issue(rights: Rights): DocumentGrant;
  revoke(grant: DocumentGrant): void;
  /** Invalidates all issued tickets. Existing snapshots/drafts stay unchanged. */
  advanceGeneration(): void;
  read(grant: DocumentGrant, signal: AbortSignal): Promise<DocumentSnapshot>;
  write(grant: DocumentGrant, expectedRevision: string, source: string, signal: AbortSignal): Promise<DocumentSnapshot>;
  dispose(): void;
}
/** Trusted policy controls. Only opaque grants cross into the host session binding. */
export interface DocumentGrantOwner extends DocumentOwner {
  /** Establish an expiring root. Legacy issue() tickets cannot delegate. */
  issueBound(scope: DocumentScope): DocumentGrant;
  /** Issue under the same document and epoch. Deny wider rights, later expiry or non-decreasing depth. */
  delegate(parent: DocumentGrant, scope: DocumentScope): DocumentGrant;
}
function parseRights(value: Rights, bounded: false): Rights;
function parseRights(value: DocumentScope, bounded: true): DocumentScope;
function parseRights(value: Rights, bounded: boolean): Rights {
  const fields = bounded ? ["principal", "read", "write", "epoch", "depth", "expiresAt"] : ["principal", "read", "write"];
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new TypeError("Invalid document grant fields");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== fields.length || fields.some(k => !Object.hasOwn(descriptors, k) || !("value" in descriptors[k]!))) throw new TypeError("Invalid document grant fields");
  // Snapshot only own data properties. Never retain the caller's policy object.
  const rights = Object.fromEntries(fields.map(k => [k, descriptors[k]!.value])) as DocumentScope;
  const { principal, read, write, epoch, depth, expiresAt } = rights;
  if (typeof principal !== "string" || !principal || principal.length > 256 || typeof read !== "boolean" || typeof write !== "boolean") throw new TypeError("Invalid document grant");
  if (bounded && ((write && !read) || typeof epoch !== "string" || !epoch || !Number.isInteger(depth) || depth < 0 || depth > 32 || !Number.isFinite(expiresAt) || expiresAt <= performance.now())) fail("denied");
  return rights;
}
/** In-memory serialized CAS owner. Injected authorize is trusted policy, not guest metadata.
 * beforeOperation must observe its abort signal to wake promptly on branch revocation.
 * Work remains pending until that callback settles. Recheck authority before synchronous CAS.
 */
export function createDocumentOwner(options: { readonly source: string; readonly authorize: (principal: string, operation: "read" | "write") => boolean; readonly beforeOperation?: (operation: "read" | "write", signal: AbortSignal) => Promise<void> }): DocumentGrantOwner {
  checkSource(options.source);
  let source = options.source, revision = 0, generation = 0, closed = false, pendingOperations = 0;
  const grants = new WeakMap<DocumentGrant, Ticket>();
  const live = new Set<Ticket>();
  const snapshot = () => Object.freeze({ revision: String(revision), source });
  function lookup(grant: DocumentGrant): Ticket {
    const ticket = grants.get(grant);
    if (!ticket) fail("denied");
    return ticket;
  }
  function active(ticket: Ticket) {
    if (closed || !live.has(ticket) || ticket.generation !== generation || (ticket.scope && performance.now() >= ticket.scope.expiresAt)) fail("revoked");
  }
  function revokeTree(root?: Ticket) {
    const removed: Ticket[] = [];
    for (const ticket of live) {
      let ancestor: Ticket | undefined = ticket;
      while (root && ancestor && ancestor !== root) ancestor = ancestor.parent;
      if (!ancestor) continue;
      live.delete(ticket);
      clearTimeout(ticket.timer);
      removed.push(ticket);
    }
    // Invalidate the entire branch before synchronous abort listeners can re-enter.
    for (const ticket of removed) ticket.revoked.abort();
  }
  function issue(rights: Rights, scope?: DocumentScope, parent?: Ticket) {
    if (closed) throw new TypeError("Invalid document grant");
    const ticket: Ticket = { ...rights, generation, scope, parent, revoked: new AbortController() };
    const grant = Object.freeze(Object.create(null)) as DocumentGrant;
    grants.set(grant, ticket);
    live.add(ticket);
    if (scope) {
      const deadline = scope.expiresAt;
      function expire() {
        const remaining = deadline - performance.now();
        if (remaining <= 0) revokeTree(ticket);
        else ticket.timer = setTimeout(expire, Math.min(2_147_483_647, Math.ceil(remaining)));
      }
      expire();
    }
    return grant;
  }
  function check(ticket: Ticket, operation: "read" | "write", signal: AbortSignal) {
    active(ticket);
    if (signal.aborted) fail("cancelled");
    for (let node: Ticket | undefined = ticket; node; node = node.parent) {
      if (!node[operation] || !options.authorize(node.principal, operation)) fail("denied");
      // A successful write or conflict also returns the current snapshot.
      if (node.scope && operation === "write" && !options.authorize(node.principal, "read")) fail("denied");
    }
    // Trusted policy may synchronously revoke, cancel or advance the generation.
    active(ticket);
    if (signal.aborted) fail("cancelled");
  }
  async function prepare(ticket: Ticket, operation: "read" | "write", signal: AbortSignal) {
    check(ticket, operation, signal);
    const work = ticket.scope ? AbortSignal.any([signal, ticket.revoked.signal]) : signal;
    try { await options.beforeOperation?.(operation, work); }
    catch (error) {
      active(ticket);
      if (signal.aborted) fail("cancelled");
      throw error;
    }
  }
  const owner: DocumentGrantOwner = {
    get snapshot() { return snapshot(); },
    inspect: () => ({ closed, generation, liveGrants: live.size, pendingOperations }),
    issue(rights) { return issue(parseRights(rights, false)); },
    issueBound(value) {
      const scope = parseRights(value, true);
      return issue(scope, scope);
    },
    delegate(grant, value) {
      const scope = parseRights(value, true);
      const parent = lookup(grant);
      active(parent);
      const limit = parent.scope;
      if (!limit || limit.epoch !== scope.epoch || scope.depth >= limit.depth || scope.expiresAt > limit.expiresAt ||
          (scope.read && !limit.read) || (scope.write && !limit.write)) fail("denied");
      return issue(scope, scope, parent);
    },
    revoke(grant) { revokeTree(lookup(grant)); },
    advanceGeneration() { generation++; revokeTree(); },
    async read(grant, signal) {
      pendingOperations++;
      try {
        const ticket = lookup(grant);
        await prepare(ticket, "read", signal);
        check(ticket, "read", signal);
        return snapshot();
      } finally { pendingOperations--; }
    },
    async write(grant, expectedRevision, next, signal) {
      pendingOperations++;
      try {
        checkSource(next);
        checkExpectedRevision(expectedRevision);
        const ticket = lookup(grant);
        await prepare(ticket, "write", signal);
        // No await in the policy + expected-revision + commit transaction.
        check(ticket, "write", signal);
        if (expectedRevision !== String(revision)) throw new DocumentOperationError({ kind: "conflict", value: snapshot() });
        source = next; revision++; return snapshot();
      } finally { pendingOperations--; }
    },
    dispose() { if (closed) return; closed = true; generation++; revokeTree(); },
  };
  return owner;
}
