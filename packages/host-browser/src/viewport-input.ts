/**
 * Scope-bound interactive viewport input capability (pointer lock and keyboard capture).
 * Authority lives strictly in trusted host-issued grants; plain objects grant nothing.
 * Physics, camera math, and game movement policy belong downstream in application code.
 */
import type { Host, HostPlugin, Scope } from "@loop-kit/host";

export type ViewportInputErrorCode =
  | "E_VIEWPORT_INPUT_DENIED"
  | "E_VIEWPORT_INPUT_REVOKED"
  | "E_VIEWPORT_INPUT_DISPOSED"
  | "E_VIEWPORT_INPUT_UNSUPPORTED";

/** Typed failure for viewport input denial, revocation, disposal, or missing platform APIs. */
export class ViewportInputError extends Error {
  constructor(
    readonly code: ViewportInputErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ViewportInputError";
  }
}

export type ViewportInputMode = "idle" | "interactive";

export type ViewportInputReleaseReason =
  | "explicit"
  | "mode-switch"
  | "escape"
  | "blur"
  | "pointerlock-lost"
  | "revoked"
  | "disposed"
  | "abort";

/** Minimal injected viewport target interface so tests need no browser globals. */
export interface ViewportInputTarget {
  readonly ownerDocument?: ViewportInputDocument | null;
  requestPointerLock?(): void | Promise<void>;
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}

/** Minimal injected Document interface for pointer-lock state and lifecycle events. */
export interface ViewportInputDocument {
  readonly defaultView?: ViewportInputWindow | null;
  readonly pointerLockElement?: unknown;
  readonly visibilityState?: string;
  exitPointerLock?(): void;
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}

/** Minimal injected Window interface for blur/focus teardown. */
export interface ViewportInputWindow {
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}

/** Explicit rights requested when issuing a host viewport-input grant. */
export interface ViewportInputGrantSpec {
  readonly pointerLock?: boolean;
  readonly keyboardCapture?: boolean;
  /** Optional allowlist of `KeyboardEvent.code` values delivered while capturing. */
  readonly allowedCodes?: readonly string[];
}

/**
 * Opaque frozen token issued by a trusted `ViewportInputOwner`.
 * Plain objects matching this shape grant no authority and are rejected.
 */
export interface ViewportInputGrant {
  readonly id: string;
  readonly pointerLock: boolean;
  readonly keyboardCapture: boolean;
  readonly allowedCodes?: readonly string[];
}

/** Scoped input events delivered while pointer lock or keyboard capture is active. */
export type ViewportInputEvent =
  | {
      readonly kind: "pointer-move";
      readonly movementX: number;
      readonly movementY: number;
      readonly buttons: number;
      readonly timeStamp: number;
    }
  | {
      readonly kind: "key-down" | "key-up";
      readonly code: string;
      readonly key: string;
      readonly repeat: boolean;
      readonly shiftKey: boolean;
      readonly ctrlKey: boolean;
      readonly altKey: boolean;
      readonly metaKey: boolean;
      readonly timeStamp: number;
    }
  | {
      readonly kind: "state";
      readonly pointerLocked: boolean;
      readonly keyboardCaptured: boolean;
      readonly mode: ViewportInputMode;
      readonly reason: ViewportInputReleaseReason | "acquired";
    };

/** Active, scope-bound session backed by a verified host grant. */
export interface ViewportInputSession {
  readonly active: boolean;
  readonly mode: ViewportInputMode;
  readonly pointerLocked: boolean;
  readonly keyboardCaptured: boolean;
  /** Request pointer lock on the owned viewport target. Rejects if ungranted, revoked, or disposed. */
  requestPointerLock(): Promise<boolean>;
  /** Begin scoped keyboard capture on the owned viewport. Throws if ungranted, revoked, or disposed. */
  startKeyboardCapture(): void;
  /** Switch interaction mode; leaving `"interactive"` deterministically releases pointer lock and keyboard capture. */
  setMode(mode: ViewportInputMode): void;
  /** Deterministically release pointer lock and keyboard capture and detach capture listeners. */
  release(reason?: ViewportInputReleaseReason): void;
  /** Subscribe to scoped input and state events. Returns an idempotent unsubscribe callback. */
  subscribe(listener: (event: ViewportInputEvent) => void): () => void;
  /** Diagnostics containing no DOM handles or grants. */
  inspect(): {
    readonly closed: boolean;
    readonly mode: ViewportInputMode;
    readonly pointerLocked: boolean;
    readonly keyboardCaptured: boolean;
    readonly listeners: number;
    readonly subscribers: number;
    readonly heldKeys: number;
  };
  /** Idempotent synchronous teardown: releases pointer lock, removes all listeners, and closes the session. */
  dispose(): void;
}

/** Trusted host-side owner that issues/revokes viewport input grants and enforces lifetime bounds. */
export interface ViewportInputOwner {
  /** Issue a frozen, unforgeable grant bound to this owner. */
  grant(spec?: ViewportInputGrantSpec): ViewportInputGrant;
  /** Immediately revoke a grant and release any sessions holding it. */
  revoke(grant: ViewportInputGrant): void;
  /** Open a scope-bound input session for an explicit grant issued by this owner. */
  openSession(options: {
    readonly grant: ViewportInputGrant;
    readonly signal?: AbortSignal;
  }): ViewportInputSession;
  /** Diagnostics containing no DOM handles or grants. */
  inspect(): {
    readonly closed: boolean;
    readonly liveGrants: number;
    readonly activeSessions: number;
    readonly listeners: number;
    readonly pointerLocked: boolean;
    readonly keyboardCaptured: boolean;
  };
  /** Idempotent synchronous teardown of all grants, sessions, pointer lock, and listeners. */
  dispose(): void;
}

/** Options for constructing an injected browser viewport-input owner. */
export interface ViewportInputOwnerOptions {
  readonly target: ViewportInputTarget;
  readonly document?: ViewportInputDocument;
  readonly window?: ViewportInputWindow;
  readonly signal?: AbortSignal;
}

/** Stable capability identity metadata for viewport input. Identity alone grants no authority. */
export const viewportInputCapability = Object.freeze({
  id: "loop:browser/viewport-input" as const,
  version: "0.1.0" as const,
});

interface GrantRecord {
  readonly spec: {
    readonly pointerLock: boolean;
    readonly keyboardCapture: boolean;
    readonly allowedCodes: ReadonlySet<string> | undefined;
  };
  revoked: boolean;
  readonly sessions: Set<{ close(reason: ViewportInputReleaseReason): void }>;
}

/**
 * Create a trusted, scope-bound viewport input owner for one target element.
 * Never reads ambient browser globals; uses injected `target` / `document` / `window`.
 */
export function createViewportInputOwner(
  options: ViewportInputOwnerOptions,
): ViewportInputOwner {
  const { target, signal } = options;
  const doc = options.document ?? target.ownerDocument ?? undefined;
  if (!doc) throw new ViewportInputError("E_VIEWPORT_INPUT_UNSUPPORTED", "Viewport target has no document");
  const win = options.window ?? doc.defaultView ?? undefined;
  if (!win) throw new ViewportInputError("E_VIEWPORT_INPUT_UNSUPPORTED", "Viewport document has no window");

  let ownerClosed = false;
  let nextGrantSeq = 0;
  const grantTable = new WeakMap<ViewportInputGrant, GrantRecord>();
  const liveGrants = new Set<ViewportInputGrant>();
  const activeSessions = new Set<{
    close(reason: ViewportInputReleaseReason): void;
    inspect(): { listeners: number; pointerLocked: boolean; keyboardCaptured: boolean };
  }>();

  const validateGrant = (grant: unknown): GrantRecord => {
    if (ownerClosed) {
      throw new ViewportInputError("E_VIEWPORT_INPUT_DISPOSED", "Viewport input owner is disposed");
    }
    if (!grant || typeof grant !== "object") {
      throw new ViewportInputError("E_VIEWPORT_INPUT_DENIED", "Explicit host viewport input grant required");
    }
    const record = grantTable.get(grant as ViewportInputGrant);
    if (!record) {
      throw new ViewportInputError("E_VIEWPORT_INPUT_DENIED", "Forged or foreign viewport input grant denied");
    }
    if (record.revoked) {
      throw new ViewportInputError("E_VIEWPORT_INPUT_REVOKED", "Viewport input grant has been revoked");
    }
    return record;
  };

  const exitLockIfOwned = () => {
    if (doc.pointerLockElement === target && typeof doc.exitPointerLock === "function") {
      try {
        doc.exitPointerLock();
      } catch {
        // Ignore platform exit errors during teardown.
      }
    }
  };

  const disposeOwner = () => {
    if (ownerClosed) return;
    ownerClosed = true;
    signal?.removeEventListener("abort", onOwnerAbort);
    for (const grant of [...liveGrants]) {
      const record = grantTable.get(grant);
      if (record) record.revoked = true;
    }
    liveGrants.clear();
    for (const session of [...activeSessions]) {
      session.close("disposed");
    }
    activeSessions.clear();
    exitLockIfOwned();
  };

  const onOwnerAbort = () => disposeOwner();
  signal?.addEventListener("abort", onOwnerAbort, { once: true });
  if (signal?.aborted) disposeOwner();

  return {
    grant(spec: ViewportInputGrantSpec = {}): ViewportInputGrant {
      if (ownerClosed) {
        throw new ViewportInputError("E_VIEWPORT_INPUT_DISPOSED", "Viewport input owner is disposed");
      }
      const pointerLock = spec.pointerLock === true;
      const keyboardCapture = spec.keyboardCapture === true;
      let allowedCodes: readonly string[] | undefined;
      let allowedSet: ReadonlySet<string> | undefined;
      if (spec.allowedCodes !== undefined) {
        if (
          !Array.isArray(spec.allowedCodes) ||
          spec.allowedCodes.length > 256 ||
          spec.allowedCodes.some((c) => typeof c !== "string" || !c.length || c.length > 64)
        ) {
          throw new TypeError("Invalid viewport input allowedCodes");
        }
        allowedCodes = Object.freeze([...new Set(spec.allowedCodes)]);
        allowedSet = new Set(allowedCodes);
      }
      const token: ViewportInputGrant = Object.freeze({
        id: `vp-grant-${++nextGrantSeq}`,
        pointerLock,
        keyboardCapture,
        ...(allowedCodes ? { allowedCodes } : {}),
      });
      grantTable.set(token, {
        spec: { pointerLock, keyboardCapture, allowedCodes: allowedSet },
        revoked: false,
        sessions: new Set(),
      });
      liveGrants.add(token);
      return token;
    },

    revoke(grant: ViewportInputGrant): void {
      const record = grantTable.get(grant);
      if (!record || record.revoked) return;
      record.revoked = true;
      liveGrants.delete(grant);
      for (const session of [...record.sessions]) {
        session.close("revoked");
      }
      record.sessions.clear();
    },

    openSession(sessionOptions): ViewportInputSession {
      const record = validateGrant(sessionOptions.grant);
      const sessionSignal = sessionOptions.signal;
      if (sessionSignal?.aborted) {
        throw new ViewportInputError("E_VIEWPORT_INPUT_DISPOSED", "Session signal already aborted");
      }

      let closed = false;
      let mode: ViewportInputMode = "idle";
      let pointerLocked = false;
      let keyboardCaptured = false;
      const heldKeys = new Set<string>();
      const subscribers = new Set<(event: ViewportInputEvent) => void>();
      const detachFns: (() => void)[] = [];
      let captureListenersAttached = false;

      const emit = (event: ViewportInputEvent) => {
        for (const fn of [...subscribers]) {
          try {
            fn(event);
          } catch {
            // Listener exceptions must not break teardown or state transitions.
          }
        }
      };

      const addScopedListener = (
        emitter: { addEventListener(t: string, fn: EventListener): void; removeEventListener(t: string, fn: EventListener): void },
        type: string,
        fn: EventListener,
      ) => {
        emitter.addEventListener(type, fn);
        detachFns.push(() => emitter.removeEventListener(type, fn));
      };

      const clearListeners = () => {
        for (const remove of detachFns.splice(0)) remove();
        captureListenersAttached = false;
      };

      const onPointerMove: EventListener = (raw) => {
        if (closed || !pointerLocked) return;
        const e = raw as MouseEvent;
        emit({
          kind: "pointer-move",
          movementX: typeof e.movementX === "number" ? e.movementX : 0,
          movementY: typeof e.movementY === "number" ? e.movementY : 0,
          buttons: typeof e.buttons === "number" ? e.buttons : 0,
          timeStamp: typeof e.timeStamp === "number" ? e.timeStamp : 0,
        });
      };

      const onKeyDown: EventListener = (raw) => {
        if (closed || (!keyboardCaptured && !pointerLocked)) return;
        const e = raw as KeyboardEvent;
        const code = typeof e.code === "string" ? e.code : "";
        const key = typeof e.key === "string" ? e.key : "";
        if (key === "Escape" || code === "Escape") {
          release("escape");
          return;
        }
        if (!keyboardCaptured) return;
        if (record.spec.allowedCodes && !record.spec.allowedCodes.has(code)) return;
        heldKeys.add(code);
        emit({
          kind: "key-down",
          code,
          key,
          repeat: !!e.repeat,
          shiftKey: !!e.shiftKey,
          ctrlKey: !!e.ctrlKey,
          altKey: !!e.altKey,
          metaKey: !!e.metaKey,
          timeStamp: typeof e.timeStamp === "number" ? e.timeStamp : 0,
        });
      };

      const onKeyUp: EventListener = (raw) => {
        if (closed || !keyboardCaptured) return;
        const e = raw as KeyboardEvent;
        const code = typeof e.code === "string" ? e.code : "";
        const key = typeof e.key === "string" ? e.key : "";
        if (record.spec.allowedCodes && !record.spec.allowedCodes.has(code)) return;
        heldKeys.delete(code);
        emit({
          kind: "key-up",
          code,
          key,
          repeat: false,
          shiftKey: !!e.shiftKey,
          ctrlKey: !!e.ctrlKey,
          altKey: !!e.altKey,
          metaKey: !!e.metaKey,
          timeStamp: typeof e.timeStamp === "number" ? e.timeStamp : 0,
        });
      };

      const onBlur: EventListener = () => {
        if (!closed && (pointerLocked || keyboardCaptured)) {
          release("blur");
        }
      };

      const onVisibilityChange: EventListener = () => {
        if (!closed && doc.visibilityState === "hidden" && (pointerLocked || keyboardCaptured)) {
          release("blur");
        }
      };

      const onPointerLockChange: EventListener = () => {
        if (closed) return;
        const isLockedOnTarget = doc.pointerLockElement === target;
        if (isLockedOnTarget && !pointerLocked) {
          pointerLocked = true;
          mode = "interactive";
          emit({ kind: "state", pointerLocked, keyboardCaptured, mode, reason: "acquired" });
        } else if (!isLockedOnTarget && pointerLocked) {
          pointerLocked = false;
          if (!keyboardCaptured) {
            mode = "idle";
            clearListeners();
          }
          emit({ kind: "state", pointerLocked, keyboardCaptured, mode, reason: "pointerlock-lost" });
        }
      };

      const onPointerLockError: EventListener = () => {
        if (!closed && pointerLocked) {
          release("pointerlock-lost");
        }
      };

      const ensureCaptureListeners = () => {
        if (captureListenersAttached) return;
        captureListenersAttached = true;
        addScopedListener(doc, "pointerlockchange", onPointerLockChange);
        addScopedListener(doc, "pointerlockerror", onPointerLockError);
        addScopedListener(doc, "mousemove", onPointerMove);
        addScopedListener(win, "keydown", onKeyDown);
        addScopedListener(win, "keyup", onKeyUp);
        addScopedListener(win, "blur", onBlur);
        addScopedListener(doc, "visibilitychange", onVisibilityChange);
      };

      const assertUsable = () => {
        if (closed || ownerClosed) {
          throw new ViewportInputError("E_VIEWPORT_INPUT_DISPOSED", "Viewport input session is disposed");
        }
        if (record.revoked) {
          throw new ViewportInputError("E_VIEWPORT_INPUT_REVOKED", "Viewport input grant has been revoked");
        }
      };

      const release = (reason: ViewportInputReleaseReason = "explicit") => {
        const wasLocked = pointerLocked;
        const wasCaptured = keyboardCaptured;
        const wasInteractive = mode !== "idle";
        pointerLocked = false;
        keyboardCaptured = false;
        mode = "idle";
        heldKeys.clear();
        clearListeners();
        if (wasLocked || doc.pointerLockElement === target) {
          exitLockIfOwned();
        }
        if (wasLocked || wasCaptured || wasInteractive) {
          emit({ kind: "state", pointerLocked: false, keyboardCaptured: false, mode: "idle", reason });
        }
      };

      const close = (reason: ViewportInputReleaseReason) => {
        if (closed) return;
        release(reason);
        closed = true;
        sessionSignal?.removeEventListener("abort", onSessionAbort);
        subscribers.clear();
        record.sessions.delete(internalHandle);
        activeSessions.delete(internalHandle);
      };

      const onSessionAbort = () => close("abort");
      sessionSignal?.addEventListener("abort", onSessionAbort, { once: true });

      const internalHandle = {
        close,
        inspect: () => ({ listeners: detachFns.length, pointerLocked, keyboardCaptured }),
      };
      record.sessions.add(internalHandle);
      activeSessions.add(internalHandle);

      const session: ViewportInputSession = {
        get active() { return !closed && !ownerClosed && !record.revoked; },
        get mode() { return mode; },
        get pointerLocked() { return pointerLocked; },
        get keyboardCaptured() { return keyboardCaptured; },

        async requestPointerLock(): Promise<boolean> {
          assertUsable();
          if (!record.spec.pointerLock) {
            throw new ViewportInputError("E_VIEWPORT_INPUT_DENIED", "Grant does not authorize pointer lock");
          }
          if (typeof target.requestPointerLock !== "function") {
            throw new ViewportInputError("E_VIEWPORT_INPUT_UNSUPPORTED", "Target does not support pointer lock");
          }
          ensureCaptureListeners();
          try {
            await Promise.resolve(target.requestPointerLock());
          } catch (error) {
            if (!keyboardCaptured) clearListeners();
            throw new ViewportInputError("E_VIEWPORT_INPUT_DENIED", `Pointer lock request failed: ${String(error)}`);
          }
          if (closed || ownerClosed || record.revoked) {
            exitLockIfOwned();
            clearListeners();
            throw new ViewportInputError(
              record.revoked ? "E_VIEWPORT_INPUT_REVOKED" : "E_VIEWPORT_INPUT_DISPOSED",
              "Viewport input session closed during pointer lock acquisition",
            );
          }
          if (doc.pointerLockElement === target && !pointerLocked) {
            pointerLocked = true;
            mode = "interactive";
            emit({ kind: "state", pointerLocked, keyboardCaptured, mode, reason: "acquired" });
          }
          return pointerLocked;
        },

        startKeyboardCapture(): void {
          assertUsable();
          if (!record.spec.keyboardCapture) {
            throw new ViewportInputError("E_VIEWPORT_INPUT_DENIED", "Grant does not authorize keyboard capture");
          }
          ensureCaptureListeners();
          if (!keyboardCaptured || mode !== "interactive") {
            keyboardCaptured = true;
            mode = "interactive";
            emit({ kind: "state", pointerLocked, keyboardCaptured, mode, reason: "acquired" });
          }
        },

        setMode(nextMode: ViewportInputMode): void {
          assertUsable();
          if (nextMode !== "idle" && nextMode !== "interactive") {
            throw new TypeError(`Invalid viewport input mode: ${String(nextMode)}`);
          }
          if (nextMode === "idle") {
            release("mode-switch");
          } else {
            mode = "interactive";
          }
        },

        release,

        subscribe(listener) {
          if (closed) throw new ViewportInputError("E_VIEWPORT_INPUT_DISPOSED", "Viewport input session is disposed");
          subscribers.add(listener);
          return () => { subscribers.delete(listener); };
        },

        inspect: () => ({
          closed,
          mode,
          pointerLocked,
          keyboardCaptured,
          listeners: detachFns.length,
          subscribers: subscribers.size,
          heldKeys: heldKeys.size,
        }),

        dispose() {
          close("disposed");
        },
      };

      return session;
    },

    inspect: () => {
      let listeners = 0;
      let pointerLocked = false;
      let keyboardCaptured = false;
      for (const s of activeSessions) {
        const info = s.inspect();
        listeners += info.listeners;
        if (info.pointerLocked) pointerLocked = true;
        if (info.keyboardCaptured) keyboardCaptured = true;
      }
      return {
        closed: ownerClosed,
        liveGrants: liveGrants.size,
        activeSessions: activeSessions.size,
        listeners,
        pointerLocked,
        keyboardCaptured,
      };
    },

    dispose: disposeOwner,
  };
}

/**
 * Browser host-kit plugin that registers a scope-bound `ViewportInputOwner` provider
 * for the selected `#id` viewport element. Plugin registration itself grants no authority;
 * callers still require an explicit host grant from the owner.
 */
export function viewportInput(options: {
  readonly key: string;
  readonly target: string;
  readonly serviceId?: string;
}): HostPlugin<"browser"> {
  if (
    !/^[a-z][a-z0-9.-]{0,63}$/.test(options.key) ||
    !/^#[A-Za-z][\w-]{0,119}$/.test(options.target)
  ) {
    throw new TypeError("Expected plugin key and simple #target selector");
  }
  if (options.serviceId !== undefined && (!options.serviceId.trim() || options.serviceId.length > 120)) {
    throw new TypeError("Invalid viewport input serviceId");
  }
  return {
    apiVersion: 1,
    identity: { id: "loop:browser/viewport-input", version: "0.1.0" },
    key: options.key,
    targets: ["browser"],
    runtime: [
      {
        key: "provider",
        host: "application",
        requires: [],
        provides: [
          {
            kind: "provider",
            host: "application",
            id: viewportInputCapability.id,
            version: viewportInputCapability.version,
            ...(options.serviceId === undefined ? {} : { serviceId: options.serviceId }),
          },
        ],
        entry: { specifier: "@loop-kit/host-browser", export: "setupViewportInput" },
        options: {
          target: options.target,
          ...(options.serviceId === undefined ? {} : { serviceId: options.serviceId }),
        },
      },
    ],
  };
}

/** Runtime module entry for `viewportInput()`. Registers a scope-bound owner on `host`. */
export async function setupViewportInput(ctx: {
  host: Host;
  scope: Scope;
  signal: AbortSignal;
  options: { target: string; serviceId?: string };
  ports: { readonly document: Document };
}): Promise<void> {
  const element = ctx.ports.document.querySelector<HTMLElement>(ctx.options.target);
  if (!element) throw new Error(`Viewport input target not found: ${ctx.options.target}`);
  const owner = createViewportInputOwner({
    target: element,
    document: ctx.ports.document,
    signal: ctx.scope.signal,
  });
  const registration = ctx.host.provide(
    viewportInputCapability,
    {
      create: () => owner,
      dispose: () => owner.dispose(),
    },
    {
      ...(ctx.options.serviceId === undefined ? {} : { serviceId: ctx.options.serviceId }),
      lifetime: "shared",
    },
  );
  ctx.scope.defer(() => registration.unregister());
  ctx.scope.defer(() => owner.dispose());
  await registration.activate();
}
