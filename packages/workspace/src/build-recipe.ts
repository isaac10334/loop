/** Inert, content-addressed build intent. Builder selection and authorization stay in the host. */
import {
  contentDigest, validateSourcePath, verifySourceSnapshot,
  type BuildProvider, type BuildReceipt, type BuildRequest, type Digest, type SourceSnapshot,
} from "./source.js";

/** Select a named task from an immutable toolchain manifest and declare its exact outputs.
 * The manifest identifies the task definition and toolchain inputs, not a local executable path. */
export interface BuildRecipeSpec {
  readonly toolchain: Digest;
  readonly task: string;
  readonly outputs: readonly string[];
}

/** A verified, immutable `loop-build-recipe-v1` descriptor; no authority is conveyed. */
export interface BuildRecipe extends BuildRecipeSpec {
  readonly format: "loop-build-recipe-v1";
  readonly digest: Digest;
}

const format = "loop-build-recipe-v1";
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const taskPattern = /^[a-z][a-z0-9-]{0,63}$/;

function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new TypeError("Expected a literal build recipe record");
  }
  const properties = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(properties).length !== keys.length) throw new TypeError("Unexpected build recipe fields");
  return Object.fromEntries(keys.map(key => {
    const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (!property?.enumerable || !Object.hasOwn(property, "value")) throw new TypeError("Unexpected build recipe fields");
    return [key, property.value];
  }));
}

function isDigest(value: unknown): value is Digest {
  return typeof value === "string" && digestPattern.test(value);
}

async function fromFields({ toolchain, task, outputs }: Record<string, unknown>): Promise<BuildRecipe> {
  if (!isDigest(toolchain)) throw new TypeError("Expected a pinned toolchain manifest digest");
  if (typeof task !== "string" || !taskPattern.test(task)) throw new TypeError("Invalid build task name");
  if (!Array.isArray(outputs) || outputs.length < 1 || outputs.length > 32) throw new TypeError("Expected 1–32 declared build outputs");
  const paths: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < outputs.length; index++) {
    const property = Object.getOwnPropertyDescriptor(outputs, index);
    if (typeof property?.value !== "string") throw new TypeError("Expected literal build output paths");
    const path = validateSourcePath(property.value);
    const folded = path.toLowerCase();
    if (seen.has(folded)) throw new TypeError("Duplicate build output path");
    seen.add(folded);
    paths.push(path);
  }
  for (const path of seen) {
    const segments = path.split("/");
    for (let count = 1; count < segments.length; count++) {
      if (seen.has(segments.slice(0, count).join("/"))) throw new TypeError("Conflicting build output paths");
    }
  }
  const payload = { format, toolchain, task, outputs: Object.freeze(paths.sort()) } as const;
  return Object.freeze({ ...payload, digest: await contentDigest(JSON.stringify(payload)) });
}

/** Canonicalize a literal recipe, with case-safe virtual paths sorted by ASCII order. */
export function createBuildRecipe(spec: BuildRecipeSpec): Promise<BuildRecipe> {
  return fromFields(fields(spec, ["toolchain", "task", "outputs"]));
}

/** Reconstruct and check a descriptor received as data, e.g. from a plugin or store. */
export async function verifyBuildRecipe(value: unknown): Promise<BuildRecipe> {
  const data = fields(value, ["format", "toolchain", "task", "outputs", "digest"]);
  if (data.format !== format || !isDigest(data.digest)) throw new TypeError("Invalid build recipe identity");
  const verified = await fromFields(data);
  if (verified.digest !== data.digest) throw new Error("Build recipe digest mismatch");
  return verified;
}

/** Trusted ports. A resolver should restrict which recipes the caller may see. The executor
 * must independently authorize effects, verify the manifest and tools, confine I/O, and
 * reconcile retries. This boundary does not itself execute tools or verify output bytes. */
export interface PinnedBuildPorts {
  resolveRecipe(digest: Digest, signal?: AbortSignal): Promise<unknown>;
  execute(request: BuildRequest, source: SourceSnapshot, recipe: BuildRecipe, signal?: AbortSignal): Promise<BuildReceipt>;
}

/** Adapt pinned recipe resolution to the existing provider interface. Reject unknown or changed
 * recipes before execution and reject cancelled or mismatched results before returning a receipt. */
export function createPinnedBuildProvider(ports: PinnedBuildPorts): BuildProvider {
  return {
    async build(input, source, signal) {
      const request = Object.freeze({ source: input.source, recipe: input.recipe, targetProfile: input.targetProfile, idempotencyKey: input.idempotencyKey });
      signal?.throwIfAborted();
      if (!isDigest(request.source) || !isDigest(request.recipe)
        || typeof request.targetProfile !== "string" || !request.targetProfile || request.targetProfile.length > 240
        || typeof request.idempotencyKey !== "string" || !request.idempotencyKey || request.idempotencyKey.length > 240) {
        throw new TypeError("Invalid pinned build request");
      }
      const verifiedSource = await verifySourceSnapshot(source);
      if (verifiedSource.digest !== request.source) throw new Error("Build request source mismatch");
      signal?.throwIfAborted();
      const recipe = await verifyBuildRecipe(await ports.resolveRecipe(request.recipe, signal));
      if (recipe.digest !== request.recipe) throw new Error("Resolved recipe does not match request pin");
      signal?.throwIfAborted();
      const result = await ports.execute(request, verifiedSource, recipe, signal);
      signal?.throwIfAborted();
      if (result.source !== request.source || result.recipe !== request.recipe || result.targetProfile !== request.targetProfile
        || result.toolchain !== recipe.toolchain || !result.outputs || typeof result.outputs !== "object" || Array.isArray(result.outputs)) {
        throw new Error("Pinned build receipt mismatch");
      }
      const entries = Object.entries(result.outputs);
      if (entries.length !== recipe.outputs.length || entries.some(([path, digest]) => !recipe.outputs.includes(path) || !isDigest(digest))) {
        throw new Error("Pinned build receipt outputs mismatch");
      }
      return Object.freeze({ source: request.source, recipe: recipe.digest, toolchain: recipe.toolchain,
        targetProfile: request.targetProfile, outputs: Object.freeze(Object.fromEntries(entries)) });
    },
  };
}
