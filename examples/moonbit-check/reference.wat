(component
  (core module $reference
    (func (export "check") (param i32) (result i32)
      local.get 0
      i32.const 1
      i32.add))
  (core instance $instance (instantiate $reference))
  (func (export "check") (param "count" u32) (result u32)
    (canon lift (core func $instance "check"))))
