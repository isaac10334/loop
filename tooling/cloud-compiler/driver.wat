;; Trusted bridge for jco 1.15.2 wasm-tools.core.wasm: single-shot, stdin to stdout.
(module
  (import "tools" "memory" (memory 23))
  (import "tools" "cabi_realloc" (func $alloc (param i32 i32 i32 i32) (result i32)))
  (import "tools" "local:wasm-tools/tools#parse" (func $parse (param i32 i32) (result i32)))
  (import "tools" "cabi_post_local:wasm-tools/tools#parse" (func $post (param i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "wasi_snapshot_preview1" "environ_sizes_get" (func $env (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_prestat_get" (func $pre (param i32 i32) (result i32)))
  (export "memory" (memory 0))
  (func (export "_start") (local $io i32) (local $p i32) (local $n i32) (local $k i32) (local $r i32)
    i32.const 0 i32.const 0 i32.const 4 i32.const 12 call $alloc local.set $io
    ;; Fail unless guest environment is empty and no directory occupies the first preopen slot.
    local.get $io local.get $io i32.const 4 i32.add call $env if unreachable end
    local.get $io i32.load local.get $io i32.load offset=4 i32.or if unreachable end
    i32.const 3 local.get $io call $pre i32.const 8 i32.ne if unreachable end
    i32.const 0 i32.const 0 i32.const 1 i32.const 65537 call $alloc local.set $p
    (block $done (loop $again
      local.get $io local.get $p local.get $n i32.add i32.store
      local.get $io i32.const 65537 local.get $n i32.sub i32.store offset=4
      i32.const 0 local.get $io i32.const 1 local.get $io i32.const 8 i32.add call $read if unreachable end
      local.get $io i32.load offset=8 local.tee $k i32.eqz br_if $done
      local.get $n local.get $k i32.add local.tee $n i32.const 65536 i32.gt_u if unreachable end
      br $again))
    local.get $p local.get $n call $parse local.set $r
    local.get $r i32.load offset=4 local.set $p
    local.get $r i32.load offset=8 local.tee $n i32.const 131072 i32.gt_u if unreachable end
    (block $end (loop $emit
      local.get $n i32.eqz br_if $end
      local.get $io local.get $p i32.store
      local.get $io local.get $n i32.store offset=4
      local.get $r i32.load8_u i32.const 1 i32.add local.get $io i32.const 1 local.get $io i32.const 8 i32.add call $write if unreachable end
      local.get $io i32.load offset=8 local.tee $k i32.eqz if unreachable end
      local.get $n local.get $k i32.sub local.set $n
      local.get $p local.get $k i32.add local.set $p
      br $emit))
    local.get $r i32.load8_u local.set $k
    local.get $r call $post
    local.get $k if i32.const 2 call $exit end))
