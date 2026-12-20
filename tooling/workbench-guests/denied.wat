;; Same invoke-v1 shape, but calls an ungranted clock. The lowered import must
;; actually be used: translators can prune unused imports from a plan.
(component
  (import "clock" (func $clock (result u64)))
  (core func $read (canon lower (func $clock)))
  (core module $guest
    (import "host" "read" (func $read (result i64)))
    (memory (export "memory") 1)
    (func (export "alloc") (param i32 i32 i32 i32) (result i32) i32.const 16)
    (func (export "invoke") (param i32 i32) (result i32)
      call $read drop i32.const 0))
  (core instance $instance (instantiate $guest (with "host" (instance (export "read" (func $read))))))
  (alias core export $instance "memory" (core memory $memory))
  (alias core export $instance "alloc" (core func $alloc))
  (func (export "invoke-v1") (param "request" (list u8)) (result (list u8))
    (canon lift (core func $instance "invoke") (memory $memory) (realloc $alloc))))
