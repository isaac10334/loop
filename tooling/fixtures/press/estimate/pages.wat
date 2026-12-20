;; SPDX-License-Identifier: MIT
;; Folded booklet: four printed pages per sheet. Round up without u32 overflow.
(component
  (core module $m
    (func (export "sheets") (param $pages i32) (result i32)
      (i32.add (i32.shr_u (local.get $pages) (i32.const 2))
        (i32.ne (i32.and (local.get $pages) (i32.const 3)) (i32.const 0)))))
  (core instance $i (instantiate $m))
  (func (export "sheets") (param "pages" u32) (result u32)
    (canon lift (core func $i "sheets"))))
