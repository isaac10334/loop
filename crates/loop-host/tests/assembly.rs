use std::{
    fs,
    path::{Path, PathBuf},
    sync::Barrier,
    thread,
};

use anyhow::Result;
use loop_host::assembly::{install, preview, preview_rollback, resolve, revoke, rollback};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::tempdir;

fn hash(value: &[u8]) -> String {
    format!("{:x}", Sha256::digest(value))
}

#[test]
fn documented_component_manifest_selects_exact_files_without_running_them() -> Result<()> {
    let docs = include_str!("../../../docs/public/cli.md");
    let example = docs
        .split("### Distribute a Component")
        .nth(1)
        .unwrap()
        .split("```json")
        .nth(1)
        .unwrap()
        .split("```")
        .next()
        .unwrap();
    let root = tempdir()?;
    let store = root.path().join("slot");
    let kit = root.path().join("kit.json");
    let component = b"not executable; installation only checks pins";
    let contract = b"package press:sheet@1.0.0; interface colors {}";
    fs::write(root.path().join("ink.wasm"), component)?;
    fs::write(root.path().join("sheet.wit"), contract)?;
    fs::write(
        &kit,
        example
            .replace("<source archive>", &hash(b"source"))
            .replace("<Cargo.lock>", &hash(b"lock"))
            .replace("<component>", &hash(component))
            .replace("<contract>", &hash(contract)),
    )?;
    let plan = preview(&store, &kit)?;
    let result = install(&store, &kit, &plan.approval)?;
    assert_eq!(result.generation, 1);
    assert_eq!(fs::read(result.directory.join("ink.wasm"))?, component);
    assert_eq!(fs::read(result.directory.join("sheet.wit"))?, contract);
    Ok(())
}

fn description(version: &str) -> Value {
    json!({"schema":1, "name":"sample", "version":version, "target":"portable",
    "contract":"sample:kit/entry@1.0.0", "sourceSha256":hash(version.as_bytes()),
    "lockSha256":hash(b"pins"), "toolchain":"rustc 1.98.0",
    "providers":[
        {"id":"math", "kind":"cargo", "files":{"Cargo.lock":hash(b"pins"),"src/lib.rs":hash(version.as_bytes())}},
        {"id":"view", "kind":"npm", "files":{"web/package.json":hash(b"{}")}}
    ]})
}

fn package(root: &Path, version: &str) -> Result<PathBuf> {
    let dir = root.join(version);
    fs::create_dir_all(dir.join("src"))?;
    fs::create_dir_all(dir.join("web"))?;
    fs::write(dir.join("src/lib.rs"), version)?;
    fs::write(dir.join("Cargo.lock"), "pins")?;
    fs::write(dir.join("web/package.json"), "{}")?;
    fs::write(dir.join("ignored"), "never installed")?;
    let path = dir.join("kit.json");
    fs::write(&path, serde_json::to_vec(&description(version))?)?;
    Ok(path)
}

fn denied<T: std::fmt::Debug>(result: Result<T>, reason: &str) {
    let error = result.unwrap_err();
    assert!(format!("{error:#}").contains(reason), "{error:#}");
}

#[test]
fn portable_kit_is_exact_bounded_and_inert() -> Result<()> {
    use loop_host::assembly::transport::{MAX_PACKAGE_BYTES, inspect, pack, pack_to, unpack};
    let temp = tempdir()?;
    let root = temp.path();
    let source = package(root, "1.0.0")?;
    let output = root.join("kit.loopkit");
    let receipt = pack_to(&source, &output)?;
    let bytes = fs::read(&output)?;
    assert_eq!(receipt.package_sha256, hash(&bytes));
    let pin = hash(&fs::read(&source)?);
    assert_eq!(inspect(&bytes)?.0.manifest_sha256, pin);
    denied(pack_to(&source, &output), "E_KIT_EXISTS");
    assert_eq!(fs::read(&output)?, bytes);
    let parent = root.join("inbox");
    fs::create_dir(&parent)?;
    denied(unpack(&bytes, &hash(b"other"), &parent), "E_KIT_PIN");
    denied(inspect(&vec![0; MAX_PACKAGE_BYTES + 1]), "E_KIT_SIZE");
    assert!(inspect(&bytes[..bytes.len() - 1]).is_err());
    let text = std::str::from_utf8(&bytes)?;
    let extra = text.replacen(
        "\"blobs\":{",
        &format!("\"blobs\":{{\"{}\":\"\",", "0".repeat(64)),
        1,
    );
    denied(unpack(extra.as_bytes(), &pin, &parent), "E_KIT_EXTRA_BLOB");
    let changed = text.replace("cGlucw==", "eHh4eA==");
    denied(unpack(changed.as_bytes(), &pin, &parent), "E_KIT_PIN");
    assert_eq!(fs::read_dir(&parent)?.count(), 0);
    let extracted = unpack(&bytes, &pin, &parent)?;
    assert_eq!(fs::read(&source)?, fs::read(&extracted)?);
    assert!(!extracted.parent().unwrap().join("ignored").exists());
    assert_eq!(pack(&extracted)?.1, bytes);
    assert_ne!(unpack(&bytes, &pin, &parent)?, extracted);
    Ok(())
}

#[test]
fn preview_install_offline_rollback_and_revoke_are_distinct() -> Result<()> {
    let temp = tempdir()?;
    let store = temp.path().join("store");
    let source = tempdir()?;
    let first = package(source.path(), "1.0.0")?;
    let second = package(source.path(), "2.0.0")?;
    let plan = preview(&store, &first)?;
    assert!(!store.exists());
    assert_eq!(plan.generation, 0);
    assert_eq!(plan.changes.added, ["math", "view"]);
    assert_eq!(plan.manifest_sha256, hash(&fs::read(&first)?));
    denied(
        install(&store, &first, &plan.manifest_sha256),
        "E_KIT_APPROVAL",
    );
    denied(install(&store, &second, &plan.approval), "E_KIT_APPROVAL");
    assert!(!store.exists());
    let one = install(&store, &first, &plan.approval)?;
    assert_eq!(one.generation, 1);
    assert!(!one.directory.join("ignored").exists());
    let next = preview(&store, &second)?;
    assert_eq!(next.active_sha256.as_ref(), Some(&one.manifest_sha256));
    assert_eq!(next.changes.modified, ["math"]);
    let two = install(&store, &second, &next.approval)?;
    assert_ne!(one.directory, two.directory);
    assert_eq!(
        fs::read_to_string(one.directory.join("src/lib.rs"))?,
        "1.0.0"
    );
    let reinstall = preview(&store, &first)?;
    let back = preview_rollback(&store)?;
    assert_ne!(back.approval, reinstall.approval);
    denied(rollback(&store, &reinstall.approval), "E_KIT_APPROVAL");
    source.close()?;
    assert_eq!(resolve(&store)?.directory, two.directory);
    let restored = rollback(&store, &back.approval)?;
    assert_eq!(restored.directory, one.directory);
    assert_eq!(restored.generation, 3);
    denied(rollback(&store, &back.approval), "E_KIT_APPROVAL");
    denied(revoke(&store, 1), "E_KIT_GENERATION");
    revoke(&store, 3)?;
    denied(resolve(&store), "E_KIT_INACTIVE");
    denied(preview_rollback(&store), "E_KIT_NO_ROLLBACK");
    let repeat = package(temp.path(), "1.0.0")?;
    denied(install(&store, &repeat, &plan.approval), "E_KIT_APPROVAL");
    let current = preview(&store, &repeat)?;
    assert_eq!(current.generation, 4);
    assert_eq!(
        install(&store, &repeat, &current.approval)?.directory,
        one.directory
    );
    Ok(())
}

#[test]
fn recipient_pins_select_exact_inputs_without_installing_or_falling_back() -> Result<()> {
    use loop_host::assembly::{resolve_candidate, stage};
    let temp = tempdir()?;
    let root = temp.path();
    let store = root.join("store");
    let request = root.join("request.json");
    let first = package(root, "1.0.0")?;
    let second = package(root, "2.0.0")?;
    let mut kit = description("2.0.0");
    kit["sourceSha256"] = json!(hash(&serde_json::to_vec(
        &json!({"src/lib.rs":hash(b"2.0.0"),"web/package.json":hash(b"{}")})
    )?));
    kit["lockSha256"] = json!(hash(&serde_json::to_vec(
        &json!({"Cargo.lock":hash(b"pins")})
    )?));
    fs::write(&second, serde_json::to_vec(&kit)?)?;
    let pins = json!({"schema":1,"manifestSha256":hash(&fs::read(&second)?),"target":"portable","contract":"sample:kit/entry@1.0.0","providers":{"math":"cargo","view":"npm"},"locks":["Cargo.lock"]});
    let choices = [first, second.clone()];
    let check = |pins: &Value| -> Result<_> {
        fs::write(&request, serde_json::to_vec(pins)?)?;
        resolve_candidate(&store, &request, &choices)
    };
    for (key, value, reason) in [
        ("target", json!("other"), "E_KIT_TARGET"),
        (
            "contract",
            json!("sample:kit/entry@1.0.1"),
            "E_KIT_CONTRACT",
        ),
        ("providers", json!({"math":"cargo"}), "E_KIT_PROVIDERS"),
        (
            "providers",
            json!({"math":"cargo","view":"native-executable"}),
            "E_KIT_PROVIDERS",
        ),
        ("locks", json!(["missing"]), "E_KIT_LOCK_PATH"),
        (
            "locks",
            json!(["Cargo.lock", "Cargo.lock"]),
            "E_KIT_LOCK_PATH",
        ),
        ("locks", json!([]), "E_KIT_SOURCE_DIGEST"),
        ("manifestSha256", json!(hash(b"missing")), "E_KIT_NO_MATCH"),
    ] {
        let mut invalid = pins.clone();
        invalid[key] = value;
        denied(check(&invalid), reason);
    }
    let mut forged = kit.clone();
    forged["lockSha256"] = json!(hash(b"invented"));
    fs::write(&second, serde_json::to_vec(&forged)?)?;
    let mut repinned = pins.clone();
    repinned["manifestSha256"] = json!(hash(&fs::read(&second)?));
    denied(check(&repinned), "E_KIT_LOCK_DIGEST");
    fs::write(&second, serde_json::to_vec(&kit)?)?;
    let selection = check(&pins)?;
    assert_eq!(selection.manifest_path, second);
    denied(
        resolve_candidate(&store, &request, &[second.clone(), second.clone()]),
        "E_KIT_AMBIGUOUS",
    );
    assert!(!store.exists());
    fs::write(root.join("2.0.0/Cargo.lock"), "changed")?;
    denied(check(&pins), "E_KIT_PIN");
    denied(
        stage(&store, &second, &selection.review.approval),
        "E_KIT_PIN",
    );
    denied(resolve(&store), "E_KIT_INACTIVE");
    Ok(())
}

#[test]
fn staging_is_inert_and_activation_requires_an_independent_current_review() -> Result<()> {
    use loop_host::assembly::{activate, preview_activation, preview_stage, stage};
    let work = tempdir()?;
    let root = work.path();
    let store = root.join("store");
    let first = package(root, "1.0.0")?;
    let second = package(root, "2.0.0")?;
    let copy = preview_stage(&store, &first)?;
    assert!(!store.exists());
    denied(install(&store, &first, &copy.approval), "E_KIT_APPROVAL");
    denied(
        stage(&store, &first, &preview(&store, &first)?.approval),
        "E_KIT_APPROVAL",
    );
    let a = stage(&store, &first, &copy.approval)?.manifest_sha256;
    assert_eq!(copy.manifest_sha256, a);
    assert!(!store.join("selection.json").exists());
    denied(resolve(&store), "E_KIT_INACTIVE");
    denied(preview_activation(&store, "../other"), "E_KIT_PIN");
    denied(activate(&store, &a, &copy.approval), "E_KIT_APPROVAL");
    let approval = preview_activation(&store, &a)?.approval;
    fs::write(first, "source no longer available")?;
    let active = activate(&store, &a, &approval)?;
    assert_eq!(active.generation, 1);
    let previous = fs::read(store.join("selection.json"))?;
    let update = preview_stage(&store, &second)?;
    let b = stage(&store, &second, &update.approval)?.manifest_sha256;
    assert_eq!(previous, fs::read(store.join("selection.json"))?);
    let change = preview_activation(&store, &b)?;
    assert_eq!(change.changes.modified, ["math"]);
    let stored = store.join("objects").join(&b).join("files/src/lib.rs");
    fs::write(&stored, "altered")?;
    denied(activate(&store, &b, &change.approval), "E_KIT_PIN");
    assert_eq!(resolve(&store)?.manifest_sha256, a);
    fs::write(&stored, "2.0.0")?;
    revoke(&store, 1)?;
    denied(activate(&store, &b, &change.approval), "E_KIT_APPROVAL");
    denied(resolve(&store), "E_KIT_INACTIVE");
    let fresh = preview_activation(&store, &b)?;
    assert_eq!(activate(&store, &b, &fresh.approval)?.generation, 3);
    Ok(())
}

#[test]
fn partial_copy_and_tampered_snapshots_never_activate() -> Result<()> {
    let temp = tempdir()?;
    let store = temp.path().join("store");
    let first = package(temp.path(), "1.0.0")?;
    let second = package(temp.path(), "2.0.0")?;
    let one = install(&store, &first, &preview(&store, &first)?.approval)?;
    let update = preview(&store, &second)?;
    // Change the last source after review, when staging would already have copied two files.
    let last = second.with_file_name("web").join("package.json");
    fs::write(&last, b"edited")?;
    denied(install(&store, &second, &update.approval), "E_KIT_PIN");
    assert_eq!(resolve(&store)?.directory, one.directory);
    assert_eq!(fs::read_dir(store.join("objects"))?.count(), 1);
    fs::write(last, b"{}")?;
    let two = install(&store, &second, &update.approval)?;
    let back = preview_rollback(&store)?;
    fs::write(one.directory.join("Cargo.lock"), b"tampered")?;
    denied(rollback(&store, &back.approval), "E_KIT_PIN");
    assert_eq!(resolve(&store)?.generation, 2);
    fs::write(two.directory.join("web/extra.js"), b"extra")?;
    denied(resolve(&store), "E_KIT_TREE");
    revoke(&store, 2)?;
    let approve = preview(&store, &first)?.approval;
    denied(install(&store, &first, &approve), "E_KIT_PIN");
    denied(resolve(&store), "E_KIT_INACTIVE");
    Ok(())
}

#[test]
fn concurrent_approvals_have_one_winner() -> Result<()> {
    let temp = tempdir()?;
    let store = temp.path().join("store");
    let a = package(temp.path(), "1.0.0")?;
    let b = package(temp.path(), "2.0.0")?;
    let ready = Barrier::new(2);
    let attempt = |path: &Path| {
        let plan = preview(&store, path).unwrap();
        ready.wait();
        install(&store, path, &plan.approval)
    };
    let (a, b) = thread::scope(|s| {
        let a = s.spawn(|| attempt(&a));
        let b = attempt(&b);
        (a.join().unwrap(), b)
    });
    let winner = match (a, b) {
        (Ok(w), Err(e)) | (Err(e), Ok(w)) => {
            assert!(e.to_string().contains("E_KIT_APPROVAL"), "{e:#}");
            w
        }
        results => panic!("expected one winner: {results:?}"),
    };
    assert_eq!(resolve(&store)?.directory, winner.directory);
    assert_eq!(winner.generation, 1);
    Ok(())
}

#[cfg(any(unix, windows))]
#[test]
fn refuses_indirect_sources_and_registry_roots() -> Result<()> {
    let temp = tempdir()?;
    let path = package(temp.path(), "1.0.0")?;
    let store = temp.path().join("store");
    let alias = path.with_file_name("redirect");
    let target = path.with_file_name("src");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, &alias)?;
    #[cfg(windows)]
    if let Err(e) = std::os::windows::fs::symlink_dir(&target, &alias) {
        if e.raw_os_error() == Some(1314) {
            eprintln!("Windows symlink privilege unavailable; hardlink checks run separately");
            return Ok(());
        }
        return Err(e.into());
    }
    denied(preview(&alias, &path), "E_KIT_LINK");
    let mut kit = description("1.0.0");
    kit["providers"][0]["files"] = json!({"redirect/lib.rs": hash(b"1.0.0")});
    fs::write(&path, kit.to_string())?;
    denied(preview(&store, &path), "E_KIT_LINK");
    Ok(())
}

#[test]
fn rejects_path_aliases_links_and_executable_manifest_fields() -> Result<()> {
    let temp = tempdir()?;
    let store = temp.path().join("store");
    let path = package(temp.path(), "1.0.0")?;
    let write = |kit: Value| fs::write(&path, kit.to_string());
    for invalid in [
        "../victim",
        "C:/outside",
        "/escape",
        "a//b",
        "x:stream",
        "aux.txt",
        "dir./a",
        "src\\file",
    ] {
        let mut kit = description("1.0.0");
        kit["providers"][1]["files"][invalid] = json!(hash(b""));
        write(kit)?;
        denied(preview(&store, &path), "E_KIT_PATH");
    }
    for alias in ["src/lib.rs", "SRC/other.rs", "Cargo.lock/new"] {
        let mut kit = description("1.0.0");
        kit["providers"][1]["files"][alias] = json!(hash(b""));
        write(kit)?;
        denied(preview(&store, &path), "E_KIT_ALIAS");
    }
    for (field, invalid, reason) in [
        ("toolchain", "", "E_KIT_PROVENANCE"),
        ("lockSha256", "unpinned", "E_KIT_PROVENANCE"),
        ("version", "latest", "E_KIT_VERSION"),
        ("contract", "sample:kit/entry", "E_KIT_CONTRACT"),
    ] {
        let mut kit = description("1.0.0");
        kit[field] = json!(invalid);
        write(kit)?;
        denied(preview(&store, &path), reason);
    }
    let mut kit = description("1.0.0");
    kit["command"] = json!("run something");
    write(kit)?;
    denied(preview(&store, &path), "unknown field");
    fs::write(&path, br#"{"name":"one","n\u0061me":"two"}"#)?;
    denied(preview(&store, &path), "duplicate JSON key");
    write(description("1.0.0"))?;
    fs::hard_link(path.with_file_name("Cargo.lock"), temp.path().join("alias"))?;
    denied(preview(&store, &path), "E_KIT_LINK");
    assert!(!store.exists());
    Ok(())
}
