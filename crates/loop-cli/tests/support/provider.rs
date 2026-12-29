//! One headless frame returns the host lookup value for "key" as little-endian bytes.
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

pub fn write(dir: &Path) {
    let wasm = wat::parse_str(GUEST).unwrap();
    fs::write(dir.join("app.wasm"), &wasm).unwrap();
    fs::write(
        dir.join("app.loop.toml"),
        format!(
            r#"version=1
root="app"
[[component]]
id="app"
file="app.wasm"
sha256="{:x}"
[component.bindings]
"loopkit:runtime/lookup@0.1.0"="$host"
"#,
            Sha256::digest(&wasm)
        ),
    )
    .unwrap();
}

// The lookup writes its result at 0. Forward errors unchanged or return the
// four bytes at offset 4 as a successful list. Test inputs have no keys or state.
const GUEST: &str = r#"(component
  (import "loopkit:runtime/lookup@0.1.0" (instance $lookup
    (export "get" (func (param "key" string) (result (result u32 (error string)))))))
  (core module $heap
    (memory (export "memory") 1)
    (data (i32.const 32) "key")
    (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 64))
  (core instance $h (instantiate $heap))
  (alias core export $h "memory" (core memory $mem))
  (alias core export $h "realloc" (core func $realloc))
  (core func $get (canon lower (func $lookup "get")
    (memory $mem) (realloc $realloc)))
  (core module $guest
    (import "host" "memory" (memory 1))
    (import "host" "get" (func $get (param i32 i32 i32)))
    (func (export "frame") (param i64 i32 i32 i64 i32 i32 i32 f32 f32 i32 i32 i32) (result i32)
      i32.const 32 i32.const 3 i32.const 0 call $get
      i32.const 0 i32.load8_u if i32.const 0 return end
      i32.const 20 i32.const 4 i32.store
      i32.const 24 i32.const 4 i32.store
      i32.const 16))
  (core instance $g (instantiate $guest (with "host" (instance
    (export "memory" (memory $mem)) (export "get" (func $get))))))
  (type $input (record
    (field "sequence" u64) (field "width" u32) (field "height" u32)
    (field "elapsed-us" u64) (field "keys" (list string))
    (field "pointer" (option (tuple f32 f32))) (field "checkpoint" (option (list u8)))))
  (func $frame (param "event" $input) (result (result (list u8) (error string)))
    (canon lift (core func $g "frame") (memory $mem) (realloc $realloc)))
  (instance $app (export "input" (type $input)) (export "frame" (func $frame)))
  (export "loopkit:runtime/application@0.1.0" (instance $app)))"#;
