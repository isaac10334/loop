use super::{
    CONTROLLERS, Grants, Instance, Linked,
    controllers::{Device, Event, Kind, Snapshot},
};
use crate::profile::digest;
use anyhow::Result;
use std::fs;

// Sample twice within a frame. Return both headers and the first device and
// event from the second sample, so a destructive read cannot pass unnoticed.
const GUEST: &str = r#"(component
  (import "loopkit:runtime/controllers@0.1.0" (instance $pads
    (type $d (record (field "id" u64) (field "held" u32)
      (field "left" (tuple f32 f32)) (field "right" (tuple f32 f32))
      (field "triggers" (tuple f32 f32))))
    (export "device" (type $device (eq $d)))
    (type $k (enum "connected" "disconnected" "pressed" "released"))
    (export "kind" (type $kind (eq $k)))
    (type $e (record (field "id" u64) (field "kind" $kind) (field "buttons" u32)))
    (export "event" (type $event (eq $e)))
    (type $s (record (field "granted" bool) (field "overflow" bool)
      (field "devices" (list $device)) (field "events" (list $event))))
    (export "snapshot" (type $snapshot (eq $s)))
    (export "sample" (func (result $snapshot)))))
  (core module $heap
    (memory (export "memory") 1)
    (global $next (mut i32) (i32.const 256))
    (func (export "realloc") (param i32 i32 i32 i32) (result i32)
      global.get $next
      global.get $next i32.const 1024 i32.add global.set $next))
  (core instance $h (instantiate $heap))
  (alias core export $h "memory" (core memory $mem))
  (alias core export $h "realloc" (core func $realloc))
  (core func $sample (canon lower (func $pads "sample") (memory $mem) (realloc $realloc)))
  (core module $guest
    (import "host" "memory" (memory 1))
    (import "host" "sample" (func $sample (param i32)))
    (func (export "frame") (param i64 i32 i32 i64 i32 i32 i32 f32 f32 i32 i32 i32) (result i32)
      i32.const 16 call $sample
      i32.const 36 call $sample
      i32.const 56 i32.const 0 i32.const 56 memory.fill
      i32.const 44 i32.load if
        i32.const 56 i32.const 40 i32.load i32.const 40 memory.copy
      end
      i32.const 52 i32.load if
        i32.const 96 i32.const 48 i32.load i32.const 16 memory.copy
      end
      i32.const 4 i32.const 16 i32.store
      i32.const 8 i32.const 96 i32.store
      i32.const 0))
  (core instance $g (instantiate $guest (with "host" (instance
    (export "memory" (memory $mem)) (export "sample" (func $sample))))))
  (type $input (record
    (field "sequence" u64) (field "width" u32) (field "height" u32)
    (field "elapsed-us" u64) (field "keys" (list string))
    (field "pointer" (option (tuple f32 f32))) (field "checkpoint" (option (list u8)))))
  (func $frame (param "event" $input) (result (result (list u8) (error string)))
    (canon lift (core func $g "frame") (memory $mem) (realloc $realloc)))
  (instance $app (export "input" (type $input)) (export "frame" (func $frame)))
  (export "loopkit:runtime/application@0.1.0" (instance $app)))"#;

fn linked() -> Result<Linked> {
    let dir = tempfile::tempdir()?;
    let bytes = wat::parse_str(GUEST)?;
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
"{CONTROLLERS}"="$host"
"#,
            digest(&bytes)
        ),
    )?;
    Linked::load(path)
}

fn reading() -> Snapshot {
    let id = 0x1_0000_0002;
    Snapshot {
        granted: true,
        overflow: false,
        devices: vec![Device {
            id,
            held: 4,
            left: (-0.25, 0.5),
            right: (0., -1.),
            triggers: (0.75, 1.),
        }],
        events: vec![Event {
            id,
            kind: Kind::Pressed,
            buttons: 4,
        }],
    }
}

fn check_headers(response: &[u8], count: u8) {
    for header in response[..40].as_chunks::<20>().0 {
        assert_eq!(&header[..2], &[count, 0]);
        assert_eq!(&header[8..12], &u32::from(count).to_le_bytes());
        assert_eq!(&header[16..20], &u32::from(count).to_le_bytes());
    }
}

#[test]
fn linked_controllers_require_a_live_grant_and_a_frame_sample() -> Result<()> {
    let app = linked()?;
    let launch = |id: Option<&str>| {
        Instance::launch(
            &app,
            app.sha256(),
            Grants {
                controllers: id.map(str::to_owned),
                ..Grants::default()
            },
        )
    };
    let Err(error) = launch(Some("other")) else {
        panic!("wrong importer must fail");
    };
    assert!(error.to_string().contains("E_CONTROLLER_GRANT"));

    let mut denied = launch(None)?;
    check_headers(
        &denied.frame_with_devices(&denied.input(), None, Some(reading()), || false)?,
        0,
    );
    let mut guest = launch(Some("app"))?;
    let response = guest.frame_with_devices(&guest.input(), None, Some(reading()), || false)?;
    check_headers(&response, 1);
    assert_eq!(&response[40..48], &0x1_0000_0002u64.to_le_bytes());
    assert_eq!(&response[48..52], &4u32.to_le_bytes());
    for (axis, expected) in response[52..76]
        .as_chunks::<4>()
        .0
        .iter()
        .zip([-0.25f32, 0.5, 0., -1., 0.75, 1.])
    {
        assert_eq!(axis, &expected.to_le_bytes());
    }
    assert_eq!(&response[80..88], &response[40..48]);
    assert_eq!(response[88], 2);
    assert_eq!(&response[92..96], &4u32.to_le_bytes());

    // A headless frame must never inherit the last desktop snapshot.
    check_headers(&guest.frame(&guest.input())?, 0);
    guest.cancellation().revoke();
    let error = guest
        .frame_with_devices(&guest.input(), None, Some(reading()), || false)
        .unwrap_err();
    assert!(error.to_string().contains("E_FRAME_REVOKED"));
    Ok(())
}
