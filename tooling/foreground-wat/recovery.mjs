/** Disposable embedding only. The journal and fixed local catalog are trusted. */
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { parse } from "@bytecodealliance/jco";
import { instantiateLocal } from "./author.mjs";
import { digest } from "./recipe.mjs";

const source = await readFile(new URL("../../examples/measure-provider/consumer.wat", import.meta.url), "utf8");
const original = await parse(source);
// The fork adds one millisecond before calling its provider.
const fork = await parse(source.replace("local.get 0", "local.get 0 i32.const 1 i32.add"));
const migration = await parse(`(module
  (func (export "migrate") (param i32) (result i32)
    local.get 0 i32.const 4294967 i32.gt_u if unreachable end
    local.get 0 i32.const 1000 i32.mul))`);
export const pin = "sha256:6db9d87eecc0c044e0434dbc8e70e18b664825f08e585dadd8a08499da65fe5d";

export function seconds(value) {
  return { definition: digest(original), state: { seconds: value }, binding: "double-seconds" };
}

function validate(payload) {
  const { definition, state, binding } = payload;
  const v1 = binding === "double-seconds";
  const key = v1 ? "seconds" : "milliseconds";
  if ((!v1 && binding !== "double-ms") || definition !== digest(v1 ? original : fork) ||
      Object.keys(payload).length !== 3 || Object.keys(state).length !== 1 ||
      !Number.isInteger(state[key]) || state[key] < 0 || state[key] > 0xffffffff) {
    throw Error("Invalid snapshot");
  }
}

export function promote(payload, bytes = migration) {
  validate(payload);
  if (payload.binding !== "double-seconds") throw Error("Expected v1");
  const { state } = payload;
  if (digest(bytes) !== pin) throw Error("Wrong migrator");
  const module = new WebAssembly.Module(bytes);
  if (WebAssembly.Module.imports(module).length) throw Error("Unexpected migration import");
  const { migrate } = new WebAssembly.Instance(module, {}).exports;
  const milliseconds = migrate(state.seconds) >>> 0;
  return { definition: digest(fork), state: { milliseconds }, binding: "double-ms" };
}

// One append is both the selection and its audit record. A rollback copies a
// known good payload into a new generation. No resource or callback goes on disk.
export function open(path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS history (
      slot TEXT, generation INTEGER, payload TEXT NOT NULL, audit TEXT NOT NULL,
      PRIMARY KEY (slot, generation)
    ) STRICT`);
  const latest = db.prepare("SELECT * FROM history WHERE slot = ? ORDER BY generation DESC LIMIT 1");
  const insert = db.prepare("INSERT INTO history VALUES (?, ?, ?, ?)");
  function inspect(slot) {
    const row = latest.get(slot);
    if (row) return { ...row, payload: JSON.parse(row.payload) };
  }

  // Only the trusted host gets this closure. Approval binds the exact serialized
  // candidate and observed generation. A failed attempt consumes the decision.
  function approve(slot, expected, candidate, audit, allowed) {
    if (candidate !== null) validate(candidate);
    const payload = JSON.stringify(candidate);
    const binding = candidate?.binding;
    let spent = false;
    return function commit(interrupt) {
      if (spent) throw Error("Spent approval");
      spent = true;
      db.exec("BEGIN IMMEDIATE");
      try {
        if ((latest.get(slot)?.generation ?? 0) !== expected) throw Error("Stale writer");
        if (binding && !allowed(slot, binding)) throw Error("Revoked");
        insert.run(slot, expected + 1, payload, audit);
        interrupt?.("before");
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      interrupt?.("after");
    };
  }

  async function restore(slot, allowed, effect) {
    const { generation, payload } = inspect(slot);
    if (!payload) throw Error("Disabled");
    validate(payload);
    const { state, binding } = payload;
    const bytes = binding === "double-seconds" ? original : fork;
    function check() {
      if (latest.get(slot).generation !== generation || !allowed(slot, binding)) throw Error("Revoked");
    }
    check();
    const guest = await instantiateLocal(bytes, {
      "sample:measure/scale": { double(value) {
        check();
        effect(slot, binding, value);
        return value * 2;
      } },
    });
    check();
    return () => guest.run(state.seconds ?? state.milliseconds);
  }
  function saved(slot, generation) {
    const row = db.prepare("SELECT payload FROM history WHERE slot = ? AND generation = ?").get(slot, generation);
    return JSON.parse(row.payload);
  }
  return { approve, inspect, restore, saved, close: () => db.close() };
}
