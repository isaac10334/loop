/** Trusted, disposable Node host. Only two local producers can enter the catalog. */
import { readFile } from "node:fs/promises";
import { componentWit, parse } from "@bytecodealliance/jco";
import { instantiateLocal } from "./author.mjs";
import { digest } from "./recipe.mjs";

const scale = "sample:measure/scale@1.0.0";
const consumer = await parse(await readFile(new URL("../../examples/measure-provider/consumer.wat", import.meta.url), "utf8"));
const consumerPin = digest(consumer);

export class PreviewBudget {
  #remaining;
  constructor(limit) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error("Invalid child limit");
    this.#remaining = limit;
  }
  get remaining() { return this.#remaining; }
  reserve() {
    if (!this.#remaining) return;
    this.#remaining--;
    let held = true;
    return () => {
      if (held) this.#remaining++;
      held = false;
    };
  }
}

// One host-owned slot per resource. Only the five methods in planner.wit cross
// the boundary. The guest cannot select a scope, approval, child ID or provider.
export class Manager {
  #scope;
  #budget;
  #builder;
  #staged;
  #child;
  #pending;
  #review;
  #generation = 0;
  #beforePublish;

  constructor(scope, budget, { builder, beforePublish } = {}) {
    this.#scope = scope;
    this.#budget = budget;
    this.#builder = builder;
    this.#beforePublish = beforePublish;
    scope.own(this, async () => {
      this.remove();
      await this.#pending;
    });
  }

  #current() {
    if (this.#scope.signal.aborted || !this.#staged) return false;
    return this.#staged.id === 1 ||
      this.#builder.inspect()?.receipt.outputs["plugin.wasm"] === this.#staged.pin;
  }

  stage(id) {
    if (this.#scope.signal.aborted || this.#pending || this.#staged) return false;
    if (id === 1 && !this.#builder) {
      this.#staged = { id, bytes: consumer.slice(), pin: consumerPin };
    } else if (id === 2) {
      const artifact = this.#builder?.inspect();
      if (!artifact || digest(artifact.bytes) !== artifact.receipt.outputs["plugin.wasm"]) return false;
      this.#staged = { id, bytes: artifact.bytes, pin: digest(artifact.bytes) };
    } else return false;
    return true;
  }

  start() {
    if (!this.#current() || this.#pending || this.#child) return false;
    const release = this.#budget.reserve();
    if (!release) {
      this.remove();
      return false;
    }
    const child = { release, active: false, generation: this.#generation };
    this.#child = child;
    this.#pending = this.#launch(child, this.#staged).finally(() => {
      this.#pending = undefined;
      if (this.#child !== child) release();
    });
    return true;
  }

  async #launch(child, { id, bytes, pin }) {
    try {
      const world = (await componentWit(bytes)).replace(/\s+/g, " ").trim();
      const expected = id === 1
        ? "import " + scale + "; export run: func(value: u32) -> result<u32, u32>;"
        : "export invoke-v1: func(request: list<u8>) -> list<u8>;";
      if (digest(bytes) !== pin || world !== "package root:component; world root { " + expected + " }") {
        throw Error("Unadmitted world");
      }
      const bindings = id === 1 ? {
        "sample:measure/scale": { double: value => {
          if (this.#child !== child || !this.#current()) throw Error("Revoked");
          // The preview substitute has no access to the selected provider.
          return child.active ? value * 2 : 0;
        } },
      } : {};
      const instance = await instantiateLocal(bytes, bindings);
      await this.#beforePublish?.();
      if (this.#child !== child || child.generation !== this.#generation || !this.#current()) {
        throw Error("Withdrawn");
      }
      child.run = id === 1 ? () => instance.run(21) :
        () => Buffer.from(instance.invokeV1(new Uint8Array())).readInt32LE();
      child.preview = child.run();
      return true;
    } catch {
      if (this.#child === child) this.stop();
      return false;
    }
  }

  request(generation, binding, grants) {
    if (!this.#current() || !this.#child?.run || this.#child.active || this.#review ||
        generation !== this.#generation) return false;
    const measured = this.#staged.id === 1;
    if (binding !== Number(measured) || grants !== Number(measured)) return false;
    this.#review = Object.freeze({
      generation, artifact: this.#staged.pin, preview: this.#child.preview,
      import: measured ? scale : null, from: measured ? "substitute" : null,
      to: measured ? "local-double" : null, add: measured ? "scale.double" : null,
    });
    return true;
  }

  stop() {
    const child = this.#child;
    if (!child) return false;
    if (child.active) this.#generation++;
    this.#child = this.#review = undefined;
    if (!this.#pending) child.release();
    return true;
  }

  remove() {
    if (!this.#staged) return false;
    this.stop();
    this.#staged = undefined;
    return true;
  }

  // Host only. Object identity binds the decision to one exact request.
  get completion() { return this.#pending; }
  get review() { return this.#review; }
  get generation() { return this.#generation; }
  invalidate() {
    if (this.#child?.active) this.stop();
    else {
      this.#generation++;
      this.#review = undefined;
    }
  }
  decide(review, approve) {
    if (!review || this.#review !== review) return false;
    this.#review = undefined;
    if (approve !== true || !this.#current() || review.generation !== this.#generation) return false;
    this.#child.active = true;
    this.#generation++;
    return true;
  }
  run() {
    if (!this.#current() || !this.#child?.active) throw Error("No active child");
    return this.#child.run();
  }
}
