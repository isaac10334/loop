//! Import-free runtime application. A checkpoint contains the schema tag and
//! the little-endian counter held by the previous instance.
use anyhow::{Result, ensure};
use loop_host::profile::Linked;
use sha2::{Digest, Sha256};
use std::fs;

pub(super) fn guest(delta: u8, tag: &str, trap: bool) -> Result<Linked> {
    application(delta, tag, trap, "frame")
}

pub(super) fn bad_abi() -> Result<Linked> {
    application(1, "COUNTER1", false, "step")
}

fn application(delta: u8, tag: &str, trap: bool, export: &str) -> Result<Linked> {
    ensure!(
        tag.len() == 8 && tag.is_ascii(),
        "expected eight ASCII bytes"
    );
    let tag = i64::from_le_bytes(tag.as_bytes().try_into()?);
    let trial = if trap { "unreachable" } else { "" };
    let bytes = wat::parse_str(format!(
        r#"(component
  (core module $guest
    (memory (export "memory") 2)

    (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 128)
    (func (export "frame") (param i64 i32 i32 i64 i32 i32 i32 f32 f32 i32 i32 i32) (result i32)
      {trial}
      i32.const 16 i64.const {tag} i64.store
      local.get 9 if
        local.get 11 i32.const 12 i32.ne if unreachable end
        i32.const 24 local.get 10 i32.load offset=8 i32.store
      end
      i32.const 24 i32.const 24 i32.load i32.const {delta} i32.add i32.store
      ;; Return ok(list<u8>) at 0, pointing to the tagged counter at 16.
      i32.const 4 i32.const 16 i32.store
      i32.const 8 i32.const 12 i32.store
      i32.const 0))
  (core instance $g (instantiate $guest))
  (alias core export $g "memory" (core memory $mem))
  (alias core export $g "realloc" (core func $realloc))
  (type $input (record
    (field "sequence" u64) (field "width" u32) (field "height" u32)
    (field "elapsed-us" u64) (field "keys" (list string))
    (field "pointer" (option (tuple f32 f32))) (field "checkpoint" (option (list u8)))))
  (func $frame (param "event" $input) (result (result (list u8) (error string)))
    (canon lift (core func $g "frame") (memory $mem) (realloc $realloc)))
  (instance $app (export "input" (type $input)) (export "{export}" (func $frame)))
  (export "loopkit:runtime/application@0.1.0" (instance $app)))"#
    ))?;
    let dir = tempfile::tempdir()?;
    fs::write(dir.path().join("app.wasm"), &bytes)?;
    let path = dir.path().join("app.loop.toml");
    fs::write(
        &path,
        format!(
            r#"version=1
root="app"
[[component]]
id="app"
file="app.wasm"
sha256="{:x}"
"#,
            Sha256::digest(&bytes)
        ),
    )?;
    Linked::load(path)
}
