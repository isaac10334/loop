import { createPureByteComponentSession } from "@loop-kit/component-polyengine";
import type { PreparedTranslation } from "@loop-kit/component-polyengine";

const decode = (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0));
const page = globalThis as unknown as { foregroundByteProof: () => Promise<unknown> };
page.foregroundByteProof = async () => {
  const response = await fetch("/candidate.json", { cache: "no-store" });
  if (!response.ok) throw new Error("Candidate unavailable");
  const data = await response.json() as { digest: string; bytes: string; expected: string; translation: { plan: unknown; adapters: [string, number[]][] }; translationSha256: string; worldDigest: string };
  const componentBytes = decode(data.bytes);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", componentBytes)), n => n.toString(16).padStart(2, "0")).join("");
  if (`sha256:${hash}` !== data.digest) throw new Error("Browser candidate digest mismatch");
  const translation = { plan: data.translation.plan, adapters: new Map(data.translation.adapters.map(([key, bytes]) => [key, new Uint8Array(bytes)])) } as PreparedTranslation;
  const options = { workerUrl: new URL("/worker.js", location.href), componentBytes, translation, artifact: { sha256: hash, translationSha256: data.translationSha256, worldDigest: data.worldDigest }, exports: ["invokeV1"] };
  let mismatchRejected = false;
  try {
    const invalid = await createPureByteComponentSession({ ...options, artifact: { ...options.artifact, sha256: hash === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64) } });
    await invalid.dispose();
  } catch { mismatchRejected = true; }
  if (!mismatchRejected) throw new Error("Mismatched artifact was accepted");
  const session = await createPureByteComponentSession(options);
  let denied = false;
  try {
    try { await session.call("notAllowed", new Uint8Array()); } catch { denied = true; }
    if (!denied) throw new Error("Unallowlisted call was accepted");
    const result = await session.call("invokeV1", new Uint8Array([0, 1, 255]));
    if (!(result instanceof Uint8Array) || new TextDecoder().decode(result) !== data.expected) throw new Error("Browser and Wasmtime results differ");
  } finally { await session.dispose(); }
  const cleanup = session.inspect();
  if (!cleanup.closed || cleanup.workers !== 0 || cleanup.pendingGuestCalls !== 0) throw new Error("Browser session did not dispose");
  let closedRejected = false;
  try { await session.call("invokeV1", new Uint8Array()); } catch { closedRejected = true; }
  if (!closedRejected) throw new Error("Disposed session accepted a call");
  return { digest: data.digest, result: data.expected, mismatchRejected, unallowlistedRejected: denied, closedRejected, cleanup };
};
