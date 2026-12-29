(component
  (core module $provider
    (func $fail unreachable)
    (start $fail)
    (memory (export "memory") 1)
    (func (export "double") (param i32) (result i32) unreachable))
  (core instance $p (instantiate $provider))
  (func $double (param "value" u32) (result (result u32 (error u32)))
    (canon lift (core func $p "double") (memory (core memory $p "memory"))))
  (instance $scale (export "double" (func $double)))
  (export "sample:measure/scale@1.0.0" (instance $scale)))
