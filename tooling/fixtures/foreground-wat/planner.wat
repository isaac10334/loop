(module
  (import "cm32p2|local:foreground/management" "[method]manager.stage" (func $stage (param i32 i32) (result i32)))
  (import "cm32p2|local:foreground/management" "[method]manager.start" (func $start (param i32) (result i32)))
  (import "cm32p2|local:foreground/management" "[method]manager.request" (func $request (param i32 i32 i32 i32) (result i32)))
  (import "cm32p2|local:foreground/management" "[method]manager.stop" (func $stop (param i32) (result i32)))
  (import "cm32p2|local:foreground/management" "[method]manager.remove" (func $remove (param i32) (result i32)))
  (memory (export "cm32p2_memory") 1 1)
  (func (export "cm32p2||preview") (param i32 i32) (result i32)
    local.get 0 local.get 1 call $stage
    if (result i32) local.get 0 call $start else i32.const 0 end)
  (func (export "cm32p2||propose") (param i32 i32 i32 i32) (result i32)
    local.get 0 local.get 1 local.get 2 local.get 3 call $request)
  (func (export "cm32p2||stop") (param i32) (result i32) local.get 0 call $stop)
  (func (export "cm32p2||remove") (param i32) (result i32) local.get 0 call $remove))
