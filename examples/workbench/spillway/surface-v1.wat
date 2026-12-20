;; Public candidate: edit ROTATE from 1 to 2 for the proposal.
;; Valid request [1, 0..2]; malformed or out-of-range requests return [].
(component
  (core module $policy
    (memory (export "memory") 1)
    ;; One call at a time; supports inputs up to 65520 bytes.
    (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 16)
    (func (export "invoke") (param $p i32) (param $n i32) (result i32)
      (local $x i32)
      i32.const 0 i32.const 8 i32.store
      i32.const 4 i32.const 0 i32.store
      local.get $n i32.const 2 i32.eq
      if
        local.get $p i32.load8_u i32.const 1 i32.eq
        local.get $p i32.load8_u offset=1 local.tee $x i32.const 3 i32.lt_u
        i32.and
        if
          i32.const 8 i32.const 1 i32.store8
          i32.const 9 local.get $x
          i32.const 1 ;; ROTATE: i32 (proposal: 2)
          i32.add i32.const 3 i32.rem_u i32.store8
          i32.const 4 i32.const 2 i32.store
        end
      end
      i32.const 0))
  (core instance $i (instantiate $policy))
  (alias core export $i "memory" (core memory $memory))
  (alias core export $i "realloc" (core func $realloc))
  (func (export "invoke-v1") (param "request" (list u8)) (result (list u8))
    (canon lift (core func $i "invoke") (memory $memory) (realloc $realloc))))
