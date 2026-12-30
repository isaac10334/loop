use super::{
    Grants, Instance, Linked, POINTER,
    pointer::{Capture, Snapshot},
};
use crate::profile::digest;
use anyhow::Result;
use std::fs;

// No GPU or window. The guest returns the canonical snapshot bytes followed by
// the request result. Tab releases. By default frame 5 traps after requesting capture.
pub(crate) fn linked() -> Result<Linked> {
    linked_with_trap(5)
}

pub(crate) fn linked_with_trap(trap: u64) -> Result<Linked> {
    let guest = format!(
        r#"(component
  (import "loopkit:runtime/pointer@0.1.0" (instance $p
    (type $status (enum "free" "granted" "denied"))
    (export "capture" (type $capture (eq $status)))
    (type $record (record
      (field "focused" bool) (field "focus-changed" bool) (field "capture" $capture)
      (field "activation" bool) (field "motion" (tuple f64 f64))
      (field "wheel-lines" (tuple f64 f64)) (field "wheel-pixels" (tuple f64 f64))
      (field "pressed" u32) (field "released" u32) (field "held" u32)))
    (export "snapshot" (type $snapshot (eq $record)))
    (export "sample" (func (result $snapshot)))
    (export "request" (func (result bool)))
    (export "release" (func))))
  (core module $heap
    (memory (export "memory") 1)
    ;; Keep the list descriptors and their UTF-8 strings disjoint.
    (global $next (mut i32) (i32.const 128))
    (func (export "realloc") (param i32 i32 i32 i32) (result i32)
      global.get $next
      global.get $next local.get 3 i32.add i32.const 7 i32.add i32.const -8 i32.and
      global.set $next))
  (core instance $h (instantiate $heap))
  (alias core export $h "memory" (core memory $mem))
  (alias core export $h "realloc" (core func $realloc))
  (core func $sample (canon lower (func $p "sample") (memory $mem)))
  (core func $request (canon lower (func $p "request")))
  (core func $release (canon lower (func $p "release")))
  (core module $guest
    (import "host" "memory" (memory 1))
    (import "host" "sample" (func $sample (param i32)))
    (import "host" "request" (func $request (result i32)))
    (import "host" "release" (func $release))
    (func (export "frame") (param i64 i32 i32 i64 i32 i32 i32 f32 f32 i32 i32 i32) (result i32)
      i32.const 16 call $sample
      ;; The menu shortcut is a single key named "Tab".
      local.get 5 i32.const 1 i32.eq if (result i32)
        local.get 4 i32.load offset=4 i32.const 3 i32.eq
        local.get 4 i32.load i32.load16_u i32.const 0x6154 i32.eq i32.and
        local.get 4 i32.load i32.load8_u offset=2 i32.const 0x62 i32.eq i32.and
      else i32.const 0 end
      if
        call $release
      else
        i32.const 84 call $request i32.store8
      end
      local.get 0 i64.const {trap} i64.eq if unreachable end
      i32.const 4 i32.const 16 i32.store
      i32.const 8 i32.const 69 i32.store
      i32.const 0))
  (core instance $g (instantiate $guest (with "host" (instance
    (export "memory" (memory $mem)) (export "sample" (func $sample))
    (export "request" (func $request)) (export "release" (func $release))))))
  (type $input (record
    (field "sequence" u64) (field "width" u32) (field "height" u32)
    (field "elapsed-us" u64) (field "keys" (list string))
    (field "pointer" (option (tuple f32 f32))) (field "checkpoint" (option (list u8)))))
  (func $frame (param "event" $input) (result (result (list u8) (error string)))
    (canon lift (core func $g "frame") (memory $mem) (realloc $realloc)))
  (instance $app (export "input" (type $input)) (export "frame" (func $frame)))
  (export "loopkit:runtime/application@0.1.0" (instance $app)))"#
    );
    let dir = tempfile::tempdir()?;
    let bytes = wat::parse_str(guest)?;
    fs::write(dir.path().join("app.wasm"), &bytes)?;
    let path = dir.path().join("app.loop.toml");
    fs::write(
        &path,
        format!(
            r#"version=1
root="app"
[[component]]
id="app"
file="app.wasm"
sha256="{}"
[component.bindings]
"{POINTER}"="$host"
"#,
            digest(&bytes)
        ),
    )?;
    Linked::load(path)
}

pub(crate) fn click() -> Snapshot {
    Snapshot {
        focused: true,
        focus_changed: true,
        capture: Capture::Free,
        activation: true,
        motion: (0., 0.),
        wheel_lines: (0., 0.),
        wheel_pixels: (0., 0.),
        pressed: 1,
        released: 0,
        held: 1,
    }
}

#[test]
fn linked_pointer_requires_exact_grant_and_fresh_activation() -> Result<()> {
    let app = linked()?;
    let launch = |id: &str| {
        Instance::launch(
            &app,
            app.sha256(),
            Grants {
                pointer: Some(id.into()),
                ..Grants::default()
            },
        )
    };
    let Err(error) = launch("other") else {
        panic!("wrong importer must fail");
    };
    assert!(error.to_string().contains("E_POINTER_GRANT"));
    let mut denied = Instance::launch(&app, app.sha256(), Grants::default())?;
    assert_eq!(
        denied.frame_with_pointer(&denied.input(), Some(click()), || false)?[68],
        0
    );
    assert_eq!(denied.take_pointer_request(), None);

    let mut guest = launch("app")?;
    let response = guest.frame_with_pointer(&guest.input(), Some(click()), || false)?;
    assert_eq!(&response[..4], &[1, 1, 0, 1]);
    assert_eq!(response[68], 1);
    assert_eq!(guest.take_pointer_request(), Some(true));
    assert_eq!(guest.take_pointer_request(), None);

    let snapshot = Snapshot {
        capture: Capture::Granted,
        activation: false,
        focus_changed: false,
        motion: (-42.5, 1.),
        wheel_lines: (0., 2.),
        wheel_pixels: (3., 0.),
        pressed: 2,
        released: 1,
        held: 2,
        ..click()
    };
    let mut menu = guest.input();
    menu.keys.push("Tab".into());
    let response = guest.frame_with_pointer(&menu, Some(snapshot), || false)?;
    assert_eq!(&response[..4], &[1, 0, 1, 0]);
    assert_eq!(&response[8..16], &(-42.5f64).to_le_bytes());
    assert_eq!(&response[32..40], &2f64.to_le_bytes());
    assert_eq!(&response[40..48], &3f64.to_le_bytes());
    assert_eq!(&response[56..68], &[2, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0]);
    assert_eq!(guest.take_pointer_request(), Some(false));

    let response = guest.frame(&guest.input())?;
    assert_eq!(&response[8..], &[0; 61]);
    assert_eq!(guest.take_pointer_request(), None);
    for (focused, activation) in [(true, false), (false, true)] {
        let snapshot = Snapshot {
            focused,
            activation,
            ..click()
        };
        assert_eq!(
            guest.frame_with_pointer(&guest.input(), Some(snapshot), || false)?[68],
            0
        );
        assert_eq!(guest.take_pointer_request(), None);
    }
    let error = guest
        .frame_with_pointer(&guest.input(), Some(click()), || false)
        .unwrap_err();
    assert!(error.to_string().contains("E_FRAME_TRAP"));
    assert!(guest.cancellation().retired());
    assert_eq!(guest.take_pointer_request(), None);
    Ok(())
}
