import { describe, expect, test } from "bun:test";
import { createHost } from "@loop-kit/host";
import {
  createViewportInputOwner,
  setupViewportInput,
  viewportInput,
  viewportInputCapability,
  ViewportInputError,
  type ViewportInputEvent,
  type ViewportInputGrant,
} from "../src/index.js";

function createFakeViewportEnv() {
  const makeEmitter = () => {
    const map = new Map<string, Set<EventListener>>();
    return {
      listeners: map,
      addEventListener(type: string, fn: EventListener) {
        let set = map.get(type);
        if (!set) { set = new Set(); map.set(type, set); }
        set.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        map.get(type)?.delete(fn);
      },
      dispatch(type: string, event: Record<string, unknown> = {}) {
        for (const fn of [...(map.get(type) ?? [])]) fn(event as unknown as Event);
      },
      count() {
        let total = 0;
        for (const set of map.values()) total += set.size;
        return total;
      },
    };
  };

  const winEmitter = makeEmitter();
  const docEmitter = makeEmitter();
  const targetEmitter = makeEmitter();

  let pointerLockElement: unknown = null;
  let visibilityState = "visible";
  let exitPointerLockCalls = 0;
  let requestPointerLockCalls = 0;
  let rejectNextLock: Error | undefined;

  const win = {
    addEventListener: winEmitter.addEventListener,
    removeEventListener: winEmitter.removeEventListener,
  };
  const doc = {
    defaultView: win,
    get pointerLockElement() { return pointerLockElement; },
    get visibilityState() { return visibilityState; },
    exitPointerLock() {
      exitPointerLockCalls++;
      if (pointerLockElement !== null) {
        pointerLockElement = null;
        docEmitter.dispatch("pointerlockchange");
      }
    },
    addEventListener: docEmitter.addEventListener,
    removeEventListener: docEmitter.removeEventListener,
  };
  const target = {
    ownerDocument: doc,
    requestPointerLock() {
      requestPointerLockCalls++;
      if (rejectNextLock) {
        const err = rejectNextLock;
        rejectNextLock = undefined;
        return Promise.reject(err);
      }
      pointerLockElement = target;
      docEmitter.dispatch("pointerlockchange");
    },
    addEventListener: targetEmitter.addEventListener,
    removeEventListener: targetEmitter.removeEventListener,
  };

  return {
    win,
    doc,
    target,
    winEmitter,
    docEmitter,
    targetEmitter,
    setPointerLockElement(el: unknown) { pointerLockElement = el; },
    setVisibilityState(state: string) { visibilityState = state; },
    setRejectNextLock(err: Error) { rejectNextLock = err; },
    get exitPointerLockCalls() { return exitPointerLockCalls; },
    get requestPointerLockCalls() { return requestPointerLockCalls; },
    totalListeners: () => winEmitter.count() + docEmitter.count() + targetEmitter.count(),
  };
}

describe("scope-bound viewport input capability (LK-59)", () => {
  test("forged, foreign, partial, revoked and disposed grants are explicitly denied", async () => {
    const envA = createFakeViewportEnv();
    const envB = createFakeViewportEnv();
    const ownerA = createViewportInputOwner({ target: envA.target });
    const ownerB = createViewportInputOwner({ target: envB.target });

    // Forged plain object matching ViewportInputGrant shape must be denied.
    const forged: ViewportInputGrant = { id: "vp-grant-1", pointerLock: true, keyboardCapture: true };
    expect(() => ownerA.openSession({ grant: forged })).toThrow(ViewportInputError);
    try { ownerA.openSession({ grant: forged }); } catch (e) { expect((e as ViewportInputError).code).toBe("E_VIEWPORT_INPUT_DENIED"); }

    // Foreign owner grant must be denied.
    const foreignGrant = ownerB.grant({ pointerLock: true, keyboardCapture: true });
    try {
      ownerA.openSession({ grant: foreignGrant });
      throw new Error("expected denial");
    } catch (e) {
      expect((e as ViewportInputError).code).toBe("E_VIEWPORT_INPUT_DENIED");
    }

    // Partial grant: pointerLock only denies keyboardCapture; keyboardCapture only denies pointerLock.
    const lockOnly = ownerA.grant({ pointerLock: true, keyboardCapture: false });
    const s1 = ownerA.openSession({ grant: lockOnly });
    expect(() => s1.startKeyboardCapture()).toThrow(ViewportInputError);
    expect(await s1.requestPointerLock()).toBe(true);
    s1.dispose();

    const keysOnly = ownerA.grant({ pointerLock: false, keyboardCapture: true });
    const s2 = ownerA.openSession({ grant: keysOnly });
    await expect(s2.requestPointerLock()).rejects.toMatchObject({ code: "E_VIEWPORT_INPUT_DENIED" });
    s2.startKeyboardCapture();
    s2.dispose();

    // Revoked grant denies both existing and future sessions.
    const revocable = ownerA.grant({ pointerLock: true, keyboardCapture: true });
    const s3 = ownerA.openSession({ grant: revocable });
    await s3.requestPointerLock();
    s3.startKeyboardCapture();
    ownerA.revoke(revocable);
    expect(s3.active).toBe(false);
    expect(s3.pointerLocked).toBe(false);
    expect(s3.keyboardCaptured).toBe(false);
    expect(envA.doc.pointerLockElement).toBeNull();
    expect(envA.totalListeners()).toBe(0);
    expect(() => ownerA.openSession({ grant: revocable })).toThrow(ViewportInputError);

    // Disposed owner denies new grants and sessions.
    ownerA.dispose();
    ownerB.dispose();
    expect(() => ownerA.grant({ pointerLock: true })).toThrow(ViewportInputError);
    expect(envA.totalListeners()).toBe(0);
    expect(envB.totalListeners()).toBe(0);
  });

  test("deterministic release on mode switch, Escape, window blur, visibility hidden, pointerlock loss and scope abort", async () => {
    const env = createFakeViewportEnv();
    const scopeAbort = new AbortController();
    const owner = createViewportInputOwner({ target: env.target });
    const grant = owner.grant({ pointerLock: true, keyboardCapture: true, allowedCodes: ["KeyW", "KeyA"] });
    const session = owner.openSession({ grant, signal: scopeAbort.signal });
    const events: ViewportInputEvent[] = [];
    session.subscribe((e) => events.push(e));

    // 1. Mode switch releases pointer lock and keyboard capture cleanly.
    expect(await session.requestPointerLock()).toBe(true);
    session.startKeyboardCapture();
    env.docEmitter.dispatch("mousemove", { movementX: 12, movementY: -4, buttons: 1, timeStamp: 1 });
    env.winEmitter.dispatch("keydown", { code: "KeyW", key: "w", timeStamp: 2 });
    env.winEmitter.dispatch("keydown", { code: "KeyZ", key: "z", timeStamp: 3 }); // filtered out by allowedCodes
    expect(events.some((e) => e.kind === "pointer-move" && e.movementX === 12)).toBe(true);
    expect(
      events
        .filter((e): e is Extract<ViewportInputEvent, { kind: "key-down" | "key-up" }> => e.kind === "key-down")
        .map((e) => e.code),
    ).toEqual(["KeyW"]);

    session.setMode("idle");
    expect(session.pointerLocked).toBe(false);
    expect(session.keyboardCaptured).toBe(false);
    expect(env.doc.pointerLockElement).toBeNull();
    expect(env.totalListeners()).toBe(0);

    // 2. Escape key deterministically releases capture & pointer lock.
    await session.requestPointerLock();
    session.startKeyboardCapture();
    env.winEmitter.dispatch("keydown", { code: "Escape", key: "Escape", timeStamp: 4 });
    expect(session.pointerLocked).toBe(false);
    expect(session.keyboardCaptured).toBe(false);
    expect(env.totalListeners()).toBe(0);

    // 3. Window blur releases capture & pointer lock.
    await session.requestPointerLock();
    session.startKeyboardCapture();
    env.winEmitter.dispatch("blur");
    expect(session.pointerLocked).toBe(false);
    expect(session.keyboardCaptured).toBe(false);
    expect(env.totalListeners()).toBe(0);

    // 4. Document visibility hidden releases capture & pointer lock.
    await session.requestPointerLock();
    session.startKeyboardCapture();
    env.setVisibilityState("hidden");
    env.docEmitter.dispatch("visibilitychange");
    expect(session.pointerLocked).toBe(false);
    expect(session.keyboardCaptured).toBe(false);
    expect(env.totalListeners()).toBe(0);
    env.setVisibilityState("visible");

    // 5. External browser pointerlockchange loss updates state.
    await session.requestPointerLock();
    env.setPointerLockElement(null);
    env.docEmitter.dispatch("pointerlockchange");
    expect(session.pointerLocked).toBe(false);
    expect(env.totalListeners()).toBe(0);

    // 6. Scope abort disposes session and releases pointer lock.
    await session.requestPointerLock();
    session.startKeyboardCapture();
    scopeAbort.abort(new Error("scope disposed"));
    expect(session.active).toBe(false);
    expect(session.inspect().closed).toBe(true);
    expect(env.doc.pointerLockElement).toBeNull();
    expect(env.totalListeners()).toBe(0);
    expect(owner.inspect().activeSessions).toBe(0);

    owner.dispose();
  });

  test("independent instances have zero listener leaks and plugin setup binds to host scope", async () => {
    const envA = createFakeViewportEnv();
    const envB = createFakeViewportEnv();
    const ownerA = createViewportInputOwner({ target: envA.target });
    const ownerB = createViewportInputOwner({ target: envB.target });
    const sA = ownerA.openSession({ grant: ownerA.grant({ pointerLock: true, keyboardCapture: true }) });
    const sB = ownerB.openSession({ grant: ownerB.grant({ pointerLock: true, keyboardCapture: true }) });

    await sA.requestPointerLock();
    sA.startKeyboardCapture();
    await sB.requestPointerLock();
    sB.startKeyboardCapture();

    ownerA.dispose();
    expect(envA.totalListeners()).toBe(0);
    expect(sB.active).toBe(true);
    expect(sB.pointerLocked).toBe(true);
    expect(envB.totalListeners()).toBeGreaterThan(0);

    ownerB.dispose();
    expect(envB.totalListeners()).toBe(0);

    // Host plugin contract validation and setup wiring.
    const plugin = viewportInput({ key: "vp", target: "#canvas", serviceId: "main" });
    expect(plugin.runtime[0]?.entry).toEqual({ specifier: "@loop-kit/host-browser", export: "setupViewportInput" });
    expect(() => viewportInput({ key: "bad", target: "canvas > script" })).toThrow();

    const host = createHost();
    const scope = host.scope({ name: "viewport-test" });
    const fakeDoc = {
      ...envA.doc,
      querySelector: (sel: string) => (sel === "#canvas" ? envA.target : null),
    } as unknown as Document;
    await setupViewportInput({
      host,
      scope,
      signal: scope.signal,
      options: { target: "#canvas", serviceId: "main" },
      ports: { document: fakeDoc },
    });
    const acquired = await scope.bind(viewportInputCapability, "main").acquire();
    const resolvedOwner = acquired.value as ReturnType<typeof createViewportInputOwner>;
    expect(resolvedOwner.inspect().closed).toBe(false);
    await scope.revoke();
    expect(resolvedOwner.inspect().closed).toBe(true);
    await host.dispose();
  });
});
