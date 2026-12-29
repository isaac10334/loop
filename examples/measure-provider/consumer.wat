(component
  (type $double (func (param "value" u32) (result (result u32 (error u32)))))
  (import "sample:measure/scale@1.0.0" (instance $scale
    (export "double" (func (type $double)))))
  (alias export $scale "double" (func $double-import))

  ;; The lowered result occupies a tag and one u32 at offset zero.
  (core module $storage (memory (export "memory") 1 1))
  (core instance $storage (instantiate $storage))
  (alias core export $storage "memory" (core memory $memory))
  (core func $call (canon lower (func $double-import) (memory $memory)))
  (core module $guest
    (import "service" "call" (func $call (param i32 i32)))
    (func (export "run") (param i32) (result i32)
      local.get 0
      i32.const 0
      call $call
      i32.const 0))
  (core instance $guest (instantiate $guest
    (with "service" (instance (export "call" (func $call))))))
  (func (export "run") (type $double)
    (canon lift (core func $guest "run") (memory $memory))))
