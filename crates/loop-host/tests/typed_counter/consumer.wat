;; The application knows only the counter interface. Each method borrows
;; the same owned handle, which the application drops before returning.
(component
  (import "loopkit:fixture/counters@0.1.0" (instance $service
    (export "counter" (type $counter (sub resource)))
    (export "[method]counter.read" (func (param "self" (borrow $counter)) (result u32)))
    (export "[method]counter.add" (func (param "self" (borrow $counter)) (param "delta" u32) (result (option u32))))
    (export "open" (func (result (own $counter))))))
  (alias export $service "counter" (type $counter))
  (core func $open (canon lower (func $service "open")))
  (core func $read (canon lower (func $service "[method]counter.read")))
  (core module $storage (memory (export "memory") 1))
  (core instance $storage (instantiate $storage))
  (alias core export $storage "memory" (core memory $memory))
  (core func $add (canon lower (func $service "[method]counter.add") (memory $memory)))
  (core func $drop (canon resource.drop $counter))
  (core module $client
    (import "" "open" (func $open (result i32)))
    (import "" "read" (func $read (param i32) (result i32)))
    (import "" "add" (func $add (param i32 i32 i32)))
    (import "" "drop" (func $drop (param i32)))
    (import "" "memory" (memory 1))
    (func (export "run") (result i32) (local $counter i32)
      call $open local.set $counter
      i32.const 0 local.get $counter call $read i32.store
      ;; The lowered add writes the option tag at offset 4 and payload at 8.
      local.get $counter i32.const 5 i32.const 4 call $add
      i32.const 12 local.get $counter call $read i32.store
      local.get $counter call $drop
      i32.const 0))
  (core instance $client (instantiate $client (with "" (instance
    (export "open" (func $open))
    (export "read" (func $read))
    (export "add" (func $add))
    (export "drop" (func $drop))
    (export "memory" (memory $memory))))))
  (func (export "run") (result (tuple u32 (option u32) u32))
    (canon lift (core func $client "run") (memory $memory))))
