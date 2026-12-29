(module
  (import "cm32p2|local:foreground/builds" "[method]builder.submit"
    (func $submit (param i32 i32 i32 i32) (result i32)))
  (memory (export "cm32p2_memory") 1 1)
  ;; One borrowed string per synchronous call. Reuse its buffer on return.
  (func (export "cm32p2_realloc") (param i32 i32 i32 i32) (result i32)
    i32.const 16)
  (func (export "cm32p2||propose") (param i32 i32 i32 i32) (result i32)
    local.get 0 local.get 1 local.get 2 local.get 3 call $submit))
