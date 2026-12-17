;; Import-free echo for the browser journey and the metering boundary test.
(component
  (core module $echo
    (memory (export "memory") 1)
    (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 16)
    (func (export "invoke") (param i32 i32) (result i32)
      i32.const 0 local.get 0 i32.store
      i32.const 4 local.get 1 i32.store
      i32.const 0))
  (core instance $i (instantiate $echo))
  (alias core export $i "memory" (core memory $memory))
  (alias core export $i "realloc" (core func $realloc))
  (func (export "invoke-v1") (param "request" (list u8)) (result (list u8))
    (canon lift (core func $i "invoke") (memory $memory) (realloc $realloc))))
