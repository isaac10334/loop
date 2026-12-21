;; SPDX-License-Identifier: MIT
;; Three repeating RGB swatches: deep water, sea glass, foam.
(component
  (core module $m
    (func (export "swatch") (param $index i32) (result i32)
      (local $slot i32)
      (local.set $slot (i32.rem_u (local.get $index) (i32.const 3)))
      (select (i32.const 0x103c3b)
        (select (i32.const 0x32a69f) (i32.const 0xf6f4ed)
          (i32.eq (local.get $slot) (i32.const 1)))
        (i32.eqz (local.get $slot)))))
  (core instance $i (instantiate $m))
  (func (export "swatch") (param "index" u32) (result u32)
    (canon lift (core func $i "swatch"))))
