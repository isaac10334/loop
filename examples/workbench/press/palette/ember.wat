;; SPDX-License-Identifier: MIT
;; Three repeating RGB swatches: clay, poppy, apricot.
(component
  (core module $m
    (func (export "swatch") (param $index i32) (result i32)
      (local $slot i32)
      (local.set $slot (i32.rem_u (local.get $index) (i32.const 3)))
      (if (i32.eqz (local.get $slot)) (then (return (i32.const 0x671e11))))
      (if (result i32) (i32.eq (local.get $slot) (i32.const 1))
        (then (i32.const 0xdb4625)) (else (i32.const 0xffdc99)))))
  (core instance $i (instantiate $m))
  (func (export "swatch") (param "index" u32) (result u32)
    (canon lift (core func $i "swatch"))))
