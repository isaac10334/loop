//! Set LOOP_FILTER_PROFILE to a reviewed warm/normal filter.loop.toml from
//! examples/composed-filter. This test authorizes that fixture and runs its WGSL.
//! cargo test --locked -p loop-host --features loop-gpu --test composed -- --ignored
#![cfg(feature = "loop-gpu")]

use std::{cell::Cell, collections::BTreeMap, env};

use anyhow::{Context, Result};
use loop_host::{
    profile::Linked,
    runtime::{GPU, Grants, Instance, LOOKUP, Limits},
};

fn grants(exposure: u32) -> Grants {
    Grants {
        pointer: None,
        controllers: None,
        gpu: Some("app".into()),
        lookup: Some((
            "palette".into(),
            BTreeMap::from([("exposure".into(), exposure)]),
        )),
    }
}

#[track_caller]
fn denied<T>(result: Result<T>, expected: &str) {
    let Err(error) = result else {
        panic!("expected {expected}, but operation succeeded");
    };
    assert!(error.to_string().starts_with(expected), "{error:#}");
}

// The fixture commits two uploads (16-byte settings and 19x11 u32 pixels),
// one compute dispatch and one draw. A readback isn't a guest submission.
#[track_caller]
fn committed(instance: &Instance, frames: u64) {
    let stats = instance.graphics().expect("filter needs GPU").stats();
    assert_eq!(stats.submissions, frames);
    assert_eq!(stats.commands, 4 * frames);
    assert_eq!(stats.write_bytes, (16 + 19 * 11 * 4) * frames);
    assert_eq!(instance.input().sequence, frames);
}

#[test]
#[ignore = "requires a GPU and LOOP_FILTER_PROFILE pointing to the reviewed warm/normal filter"]
fn scoped_grants_and_transactional_frames() -> Result<()> {
    let path = env::var_os("LOOP_FILTER_PROFILE").context("set LOOP_FILTER_PROFILE")?;
    let linked = Linked::load(path)?;
    assert_eq!(linked.importer(GPU), Some("app"));
    assert_eq!(linked.importer(LOOKUP), Some("palette"));
    let pin = linked.sha256();
    let launch = |rights| Instance::launch(&linked, pin, rights);
    denied(
        Instance::launch(&linked, &"0".repeat(64), grants(17)),
        "E_PROFILE_APPROVAL",
    );
    for gpu in [None, Some("palette".into())] {
        denied(launch(Grants { gpu, ..grants(17) }), "E_GPU_GRANT");
    }
    for lookup in [None, Some(("app".into(), BTreeMap::new()))] {
        denied(
            launch(Grants {
                lookup,
                ..grants(17)
            }),
            "E_LOOKUP_GRANT",
        );
    }

    let stock = Limits::default();
    let plan = Instance::preflight(&linked, pin, &grants(17), stock, stock)?.unwrap();
    let resident = plan.validate(Default::default())?;
    let short = Limits {
        resident_bytes: resident - 1,
        ..stock
    };
    denied(
        Instance::launch_with_limits(&linked, pin, grants(17), short, short),
        "E_GPU_LIMIT: resident",
    );
    let tight = Limits {
        commands: 3,
        ..stock
    };
    let mut limited = Instance::launch_with_limits(&linked, pin, grants(17), tight, tight)?;
    denied(
        limited.frame(&limited.input()),
        "E_GPU_LIMIT: commands requested=4 available=3",
    );
    committed(&limited, 0);
    assert!(limited.cancellation().retired());
    drop(limited);

    let mut old = launch(grants(17))?;
    let mut sibling = launch(grants(62))?;
    eprintln!("filter GPU: {}", old.graphics().unwrap().adapter());
    let old_gate = old.cancellation();
    let first = sibling.input();
    // Three tint bytes followed by this instance's preset destructor count.
    assert_eq!(old.frame(&old.input())?, [17, 8, 0, 1, 0, 0, 0]);
    assert_eq!(sibling.frame(&first)?, [62, 31, 0, 1, 0, 0, 0]);
    let old_image = old.capture()?;
    let sibling_image = sibling.capture()?;
    assert_eq!(old_image.len(), 19 * 11 * 4);
    assert_eq!(sibling_image.len(), old_image.len());
    // At (0,0) the clamped blur contributes (11+23)/8 = 4 before tint.
    assert_eq!(old_image[..4], [21, 12, 4, 255]);
    assert_eq!(sibling_image[..4], [66, 35, 4, 255]);
    committed(&old, 1);
    committed(&sibling, 1);

    let mut fail = old.input();
    fail.keys.push("fail-after-submit".into());
    denied(old.frame(&fail), "E_FRAME: discard staged filter batch");
    assert!(old_gate.retired());
    denied(old.frame(&old.input()), "E_FRAME_REVOKED");
    denied(old.capture(), "E_FRAME_REVOKED");
    committed(&old, 1);
    drop(old);

    let mut replacement = launch(grants(17))?;
    let replacement_gate = replacement.cancellation();
    old_gate.revoke(); // late interrupt must not reach the new engine
    assert!(!replacement_gate.retired());
    assert_eq!(
        replacement.frame(&replacement.input())?,
        [17, 8, 0, 1, 0, 0, 0]
    );
    assert_eq!(replacement.capture()?, old_image);
    committed(&replacement, 1);

    // Stale admission is recoverable, unlike a failure after entering Wasm.
    denied(sibling.frame(&first), "E_FRAME_STALE");
    committed(&sibling, 1);
    assert_eq!(sibling.frame(&sibling.input())?, [62, 31, 0, 2, 0, 0, 0]);
    assert_eq!(sibling.capture()?, sibling_image);
    sibling.cancellation().revoke();
    denied(sibling.frame(&sibling.input()), "E_FRAME_REVOKED");
    denied(sibling.capture(), "E_FRAME_REVOKED");
    committed(&sibling, 2);
    drop(sibling);

    // Admit the call, let the guest stage its batch, then cancel at commit.
    let polls = Cell::new(0);
    let result = replacement.frame_with_cancel(&replacement.input(), || {
        polls.set(polls.get() + 1);
        polls.get() == 2
    });
    denied(result, "E_FRAME_CANCELLED");
    assert_eq!(polls.get(), 2);
    assert!(replacement_gate.retired());
    committed(&replacement, 1);
    drop(replacement);

    // A retained handle is weak: dropping a healthy instance retires it too.
    let fresh = launch(grants(17))?;
    let gate = fresh.cancellation();
    assert!(!gate.retired());
    committed(&fresh, 0);
    drop(fresh);
    assert!(gate.retired());
    Ok(())
}
