/** A host lends one submission for one immutable editor revision. No shared cache. */
import { compile, digest, recipe } from "./recipe.mjs";

export class Builder {
  #editor;
  #revision;
  #snapshot;
  #now;
  #deadline;
  #closed;
  #artifact;
  #job;
  #stage;

  constructor(editor, now = Date.now, stage = bytes => bytes.slice()) {
    this.#editor = editor;
    this.#revision = editor.revision;
    this.#snapshot = editor.snapshot;
    this.#now = now;
    this.#deadline = now() + 30_000;
    this.#stage = stage;
  }

  #collect() {
    if (this.#now() >= this.#deadline) this.#close("expired");
    if (this.#revision !== this.#editor.revision || this.#snapshot !== this.#editor.snapshot) {
      this.#close("stale");
    }
    return this.#closed;
  }

  #close(reason) {
    this.#closed ??= reason;
    this.#artifact = undefined;
  }

  // The sole WIT method. A true result acknowledges queueing, never admission.
  submit(revision, draft) {
    if (this.#collect() || this.#job || revision !== this.#revision ||
        draft !== this.#snapshot.files["draft.wat"]) return false;
    this.#job = this.#build(draft);
    return true;
  }

  async #build(draft) {
    try {
      if (Buffer.byteLength(draft) > 512) throw Error("source quota");
      const bytes = await compile(draft);
      if (this.#collect()) return this.#closed;
      const expected = digest(bytes);
      const staged = (await this.#stage(bytes)).slice();
      if (digest(staged) !== expected) throw Error("digest mismatch");
      // No yield between checking editor, lease and cancellation and publishing.
      if (this.#collect()) return this.#closed;
      const receipt = Object.freeze({
        source: this.#snapshot.digest, recipe: recipe.digest, toolchain: recipe.toolchain,
        targetProfile: "loop:cli/invoke-v1", outputs: Object.freeze({ "plugin.wasm": expected }),
      });
      this.#artifact = { bytes: staged, receipt };
      return "built";
    } catch (error) {
      return this.#collect() ?? error.message;
    }
  }

  // Trusted owner only. Collection is lazy on access and explicit on disposal.
  get completion() { return this.#job; }
  inspect() {
    if (this.#collect() || !this.#artifact) return;
    const { bytes, receipt } = this.#artifact;
    return { bytes: bytes.slice(), receipt };
  }
  cancel() { this.#close("cancelled"); }
  revoke() { this.#close("revoked"); }
}
