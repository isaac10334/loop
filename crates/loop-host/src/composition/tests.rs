use super::*;

fn node(id: &str, source: &str, bindings: &[(&str, &str)]) -> Node {
    let bytes = wat::parse_str(source).unwrap();
    Node {
        id: id.into(),
        sha256: format!("{:x}", Sha256::digest(&bytes)),
        bytes,
        bindings: bindings
            .iter()
            .map(|(name, provider)| (name.to_string(), provider.to_string()))
            .collect(),
    }
}

const SOURCE: &str = "demo:math/source@1.0.0";
const APP: &str = r#"(component
    (import "demo:math/source@1.0.0" (instance $s (export "read" (func (result u32)))))
    (core func $read (canon lower (func $s "read")))
    (core module $m
        (import "" "read" (func $read (result i32)))
        (func (export "run") (result i32) call $read i32.const 1 i32.add))
    (core instance $i (instantiate $m (with "" (instance (export "read" (func $read))))))
    (func (export "run") (result u32) (canon lift (core func $i "run"))))"#;
const SOURCE_COMPONENT: &str = r#"(component
    (core module $m (func (export "read") (result i32) i32.const 41))
    (core instance $i (instantiate $m))
    (func $read (result u32) (canon lift (core func $i "read")))
    (instance (export "demo:math/source@1.0.0") (export "read" (func $read)))
    (export "secret" (func $read)))"#;

fn app(provider: &str) -> Node {
    node("app", APP, &[(SOURCE, provider)])
}
fn provider() -> Node {
    node("provider", SOURCE_COMPONENT, &[])
}

fn run(bytes: Vec<u8>, host_value: Option<u32>) -> u32 {
    use wasmtime::{
        Engine, Store,
        component::{Component, Linker},
    };
    let engine = Engine::default();
    let component = Component::new(&engine, bytes).unwrap();
    let mut store = Store::new(&engine, ());
    let mut linker = Linker::<()>::new(&engine);
    if let Some(value) = host_value {
        assert!(linker.instantiate_pre(&component).is_err());
        linker
            .instance(SOURCE)
            .unwrap()
            .func_wrap("read", move |_, (): ()| Ok((value,)))
            .unwrap();
    }
    let instance = linker.instantiate(&mut store, &component).unwrap();
    let run = instance
        .get_typed_func::<(), (u32,)>(&mut store, "run")
        .unwrap();
    run.call(&mut store, ()).unwrap().0
}

#[test]
fn executes_only_the_selected_provider_and_exports_only_root() -> Result<()> {
    let bytes = compose("app", vec![app("provider"), provider()])?;
    assert_eq!(bytes, compose("app", vec![provider(), app("provider")])?);
    let boundary = inspect(&bytes)?;
    assert!(boundary.imports.is_empty());
    assert_eq!(boundary.exports, ["run"]);
    assert_eq!(run(bytes, None), 42);
    let swap = node(
        "provider",
        &SOURCE_COMPONENT.replace("const 41", "const 8"),
        &[],
    );
    assert_eq!(run(compose("app", vec![swap, app("provider")])?, None), 9);
    Ok(())
}

#[test]
fn diamond_embeds_one_instance_of_the_shared_provider() -> Result<()> {
    let root = node(
        "app",
        r#"(component
        (import "demo:math/left@1.0.0" (instance))
        (import "demo:math/right@1.0.0" (instance)))"#,
        &[
            ("demo:math/left@1.0.0", "left"),
            ("demo:math/right@1.0.0", "right"),
        ],
    );
    let side = |id: &str| {
        node(
            id,
            &format!(
                r#"(component
        (import "{SOURCE}" (instance (export "read" (func (result u32)))))
        (instance (export "demo:math/{id}@1.0.0")))"#
            ),
            &[(SOURCE, "provider")],
        )
    };
    let bytes = compose("app", vec![root, side("left"), side("right"), provider()])?;
    let mut definitions = 0;
    let mut instances = 0;
    for event in Parser::new(0).parse_all(&bytes) {
        match event? {
            Payload::ComponentSection { .. } => definitions += 1,
            Payload::ComponentInstanceSection(section) => {
                for item in section {
                    if matches!(item?, wasmparser::ComponentInstance::Instantiate { .. }) {
                        instances += 1;
                    }
                }
            }
            _ => {}
        }
    }
    assert_eq!((definitions, instances), (4, 4));
    Ok(())
}

#[test]
fn only_explicit_host_edges_reach_the_outer_linker() -> Result<()> {
    let bytes = compose("app", vec![app(HOST)])?;
    assert_eq!(inspect(&bytes)?.imports, [SOURCE]);
    assert_eq!(run(bytes, Some(11)), 12);
    Ok(())
}

fn denied(nodes: Vec<Node>, reason: &str) {
    let error = compose("app", nodes).unwrap_err();
    assert!(format!("{error:#}").contains(reason), "{error:#}");
}

#[test]
fn rejects_invalid_pins_ids_graphs_and_limits() {
    let mut bad = app(HOST);
    bad.bytes.push(0);
    denied(vec![bad], "SHA-256 mismatch");
    let mut bad = app(HOST);
    bad.sha256.make_ascii_uppercase();
    denied(vec![bad], "SHA-256 mismatch");
    denied(vec![provider()], "unknown component node app");
    denied(vec![node(HOST, "(component)", &[])], "invalid component ID");
    denied(vec![app(HOST), app(HOST)], "duplicate node");
    denied(vec![app("provider")], "unknown component node provider");
    denied(vec![app("app")], "cycle");
    denied(
        vec![app("provider"), node("provider", APP, &[(SOURCE, "app")])],
        "cycle",
    );
    denied(vec![app(HOST), provider()], "disconnected");
    denied(
        (0..=MAX_NODES).map(|_| app(HOST)).collect(),
        "too many component nodes",
    );
    let mut bad = app(HOST);
    bad.bindings = (0..=MAX_BINDINGS)
        .map(|i| (i.to_string(), HOST.into()))
        .collect();
    denied(vec![bad], "too many bindings");
    denied(
        vec![node("app", "(module)", &[])],
        "expected binary Component",
    );
}

#[test]
fn rejects_missing_or_unused_bindings_and_wrong_provider_contracts() {
    denied(vec![node("app", APP, &[])], "missing binding");
    denied(
        vec![node("app", "(component)", &[(SOURCE, HOST)])],
        "unused binding",
    );
    denied(
        vec![node(
            "app",
            &APP.replace("@1.0.0", ""),
            &[("demo:math/source", HOST)],
        )],
        "versioned interface",
    );
    let wrong_version = node("provider", &SOURCE_COMPONENT.replace("1.0.0", "1.0.1"), &[]);
    denied(vec![app("provider"), wrong_version], "must export exactly");
    let wrong_type = node("provider", &SOURCE_COMPONENT.replace("u32", "s32"), &[]);
    denied(vec![app("provider"), wrong_type], "incompatible binding");
}

#[test]
fn host_authority_does_not_spread_to_a_provider_or_merge_across_versions() {
    let port = "demo:host/private@1.0.0";
    let with_host = |source: &str, name: &str| {
        source.replacen(
            "(component",
            &format!(r#"(component (import "{name}" (instance))"#),
            1,
        )
    };
    let root = || {
        node(
            "app",
            &with_host(APP, port),
            &[(SOURCE, "provider"), (port, HOST)],
        )
    };
    let leaf = |name: &str, bindings: &[(&str, &str)]| {
        node("provider", &with_host(SOURCE_COMPONENT, name), bindings)
    };
    denied(vec![root(), leaf(port, &[])], "missing binding provider");
    denied(
        vec![root(), leaf(port, &[(port, HOST)])],
        "shared host port",
    );
    let patch = "demo:host/private@1.0.1";
    denied(
        vec![root(), leaf(patch, &[(patch, HOST)])],
        "conflicting host versions",
    );
}

#[test]
fn incidental_wasi_requires_explicit_identical_trap_shapes() -> Result<()> {
    let trap = "wasi:cli/exit@0.2.9";
    let with_trap = |source: &str, member: &str| {
        source.replacen(
            "(component",
            &format!(r#"(component (import "{trap}" (instance {member}))"#),
            1,
        )
    };
    let member = r#"(export "exit" (func))"#;
    let root = |shape: &str| {
        node(
            "app",
            &with_trap(APP, shape),
            &[(SOURCE, "provider"), (trap, HOST)],
        )
    };
    let leaf = || {
        node(
            "provider",
            &with_trap(SOURCE_COMPONENT, member),
            &[(trap, HOST)],
        )
    };
    let output = compose("app", vec![root(member), leaf()])?;
    assert_eq!(inspect(&output)?.imports, [trap]);
    denied(vec![root(""), leaf()], "conflicting WASI trap shape");
    denied(
        vec![
            node("app", &with_trap(APP, member), &[(SOURCE, "provider")]),
            leaf(),
        ],
        "missing binding",
    );
    Ok(())
}

#[test]
fn two_ports_must_preserve_nominal_resource_identity() -> Result<()> {
    let consumer = r#"(component
        (import "demo:tokens/left@1.0.0" (instance $left (export "token" (type (sub resource)))))
        (alias export $left "token" (type $token))
        (import "demo:tokens/right@1.0.0" (instance (export "token" (type (eq $token))))))"#;
    let issuer = r#"(component
        (type $token (resource (rep i32)))
        (instance $tokens (export "token" (type $token)))
        (export "demo:tokens/left@1.0.0" (instance $tokens))
        (export "demo:tokens/right@1.0.0" (instance $tokens)))"#;
    let root = |right: &str| {
        node(
            "app",
            consumer,
            &[
                ("demo:tokens/left@1.0.0", "issuer"),
                ("demo:tokens/right@1.0.0", right),
            ],
        )
    };
    let leaf = |id: &str| node(id, issuer, &[]);
    denied(
        vec![root(HOST), leaf("issuer")],
        "depends on a non-host interface",
    );
    let bytes = compose("app", vec![root("issuer"), leaf("issuer")])?;
    assert!(inspect(&bytes)?.imports.is_empty());
    // Equal hashes and equal resource names do not imply equal resource identities.
    denied(
        vec![root("second"), leaf("issuer"), leaf("second")],
        "resource",
    );
    Ok(())
}
