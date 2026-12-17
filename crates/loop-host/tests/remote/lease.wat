;; No WASI, transport, numeric capability identifiers or ambient credentials.
;; Each i32 in the core module is a canonical ABI handle, not the host rep.
(component
  (import "lease" (type $lease (sub resource)))
  (import "read" (func $read (param "item" (borrow $lease)) (result u32)))
  (import "return-to-owner" (func $give (param "item" (own $lease)) (result u32)))
  (core func $inspect (canon lower (func $read)))
  (core func $send (canon lower (func $give)))
  (core func $drop (canon resource.drop $lease))
  (core module $client
    (import "" "inspect" (func $inspect (param i32) (result i32)))
    (import "" "send" (func $send (param i32) (result i32)))
    (import "" "drop" (func $drop (param i32)))
    (global $saved (mut i32) (i32.const 0))
    (func (export "peek") (param i32) (result i32)
      local.get 0 global.set $saved
      local.get 0 call $inspect
      local.get 0 call $drop)
    (func (export "replay") (result i32) global.get $saved call $inspect)
    (func (export "give") (param i32) (result i32)
      local.get 0 global.set $saved
      local.get 0 call $send)
    (func (export "dispose") (param i32)
      local.get 0 global.set $saved
      local.get 0 call $drop)
    (func (export "lend-as-own") (param i32) (result i32) local.get 0 call $send))
  (core instance $client (instantiate $client (with "" (instance
    (export "inspect" (func $inspect)) (export "send" (func $send)) (export "drop" (func $drop))))))
  (func (export "peek") (param "item" (borrow $lease)) (result u32)
    (canon lift (core func $client "peek")))
  (func (export "replay") (result u32) (canon lift (core func $client "replay")))
  (func (export "give") (param "item" (own $lease)) (result u32)
    (canon lift (core func $client "give")))
  (func (export "dispose") (param "item" (own $lease)) (canon lift (core func $client "dispose")))
  (func (export "lend-as-own") (param "item" (borrow $lease)) (result u32)
    (canon lift (core func $client "lend-as-own"))))
