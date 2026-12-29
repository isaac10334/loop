//! A desk stores only the reference returned by materialize. Each operation
//! reopens the current private store and derives coverage from its snapshot.
use super::super::{META_GRAPH_FORMAT, NodeKind, WorkspaceGraph, WorkspaceNode, plain_entry};
use super::*;
use std::{collections::BTreeMap, fs, io::Write};

const REF: &str = ".loop-provider.json";

fn filename(key: &str) -> String {
    format!("provider-{key}.wat")
}

fn reference(state: &Head, object: &str) -> Value {
    json!({"format":"loop-provider-view-v1","instance":state.instance,"generation":state.generation,"epoch":state.epoch,"object":object})
}

pub(super) fn read_reference(state: &Head, path: &Path) -> Result<String> {
    ensure!(plain_entry(path)?.is_file(), "expected a desk reference");
    let desk = decode_strict_json(&input(fs::File::open(path)?)?)?;
    let object = desk["object"].as_str().context("missing root")?;
    ensure!(
        desk == reference(state, object),
        "stale or foreign provider view"
    );
    Ok(object.to_owned())
}

// Snapshot keys are validated by snapshot_bytes. Reuse the file engine's
// closure and portable path rules, including case-insensitive collisions.
fn projection(snapshot: &Value, object: &str) -> Result<Vec<String>> {
    let mut nodes = BTreeMap::new();
    for (id, item) in snapshot["objects"]
        .as_object()
        .context("expected objects")?
    {
        nodes.insert(
            id.clone(),
            WorkspaceNode {
                id: id.clone(),
                kind: NodeKind::Package,
                deps: item["requires"]
                    .as_object()
                    .context("expected requirements")?
                    .keys()
                    .cloned()
                    .collect(),
                files: BTreeMap::from([(
                    filename(id),
                    bytes_digest(item["source"].as_str().context("expected text")?.as_bytes()),
                )]),
            },
        );
    }
    let graph = WorkspaceGraph {
        format: META_GRAPH_FORMAT.into(),
        workspace_id: "providers".into(),
        ingress: None,
        nodes,
    };
    Ok(graph.resolve_partial_closure(&[object.into()])?)
}

pub(super) fn materialize(
    db: &Connection,
    state: &Head,
    object: &str,
    dest: &Path,
) -> Result<Value> {
    let snapshot = snapshot(db, &state.generation)?;
    let keys = projection(&snapshot, object)?;
    let desk = reference(state, object);
    fs::create_dir(dest).context("expected a new view directory")?;
    for key in keys {
        fs::write(
            dest.join(filename(&key)),
            snapshot["objects"][&key]["source"].as_str().unwrap(),
        )?;
    }
    fs::write(dest.join(REF), serde_json::to_vec(&desk)?)?;
    Ok(desk)
}

struct Build {
    object: String,
    source: String,
    wasm: Vec<u8>,
}

fn compile(db: &Connection, state: &Head, view: &Path) -> Result<Build> {
    ensure!(plain_entry(view)?.is_dir(), "expected a provider directory");
    let mut files = BTreeMap::new();
    for entry in fs::read_dir(view)? {
        let entry = entry?;
        ensure!(
            plain_entry(&entry.path())?.is_file() && files.len() <= 256,
            "unexpected provider entry"
        );
        files.insert(
            entry
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("invalid filename"))?,
            entry.path(),
        );
    }
    let object = read_reference(state, &files.remove(REF).context("missing reference")?)?;
    let snapshot = snapshot(db, &state.generation)?;
    let keys = projection(&snapshot, &object)?;
    ensure!(
        files.len() == keys.len(),
        "incomplete or unexpected provider coverage"
    );
    let engine = wasmtime::Engine::default();
    let mut root = None;
    for key in keys {
        let path = files
            .remove(&filename(&key))
            .context("missing provider source")?;
        let source = String::from_utf8(input(fs::File::open(path)?)?)?;
        let item = &snapshot["objects"][&key];
        ensure!(
            key == object || item["source"] == source,
            "dependency was edited"
        );
        let wasm = wat::parse_str(&source)?;
        let module = wasmtime::Module::new(&engine, &wasm)?;
        for import in module.imports() {
            ensure!(
                item["requires"].get(import.module()).is_some(),
                "undeclared provider dependency"
            );
        }
        if key == object {
            root = Some(Build {
                object: key,
                source,
                wasm,
            });
        }
    }
    root.context("missing root provider")
}

pub(super) fn build(db: &Connection, state: &Head, view: &Path, output: &Path) -> Result<Value> {
    let result = compile(db, state, view)?;
    let parent = output
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    ensure!(
        !parent.canonicalize()?.starts_with(view.canonicalize()?),
        "write the build outside the view"
    );
    fs::File::create_new(output)?.write_all(&result.wasm)?;
    Ok(
        json!({"object":result.object,"generation":state.generation,"digest":bytes_digest(&result.wasm)}),
    )
}

pub(super) fn proposal(db: &Connection, current: &Head, view: &Path) -> Result<(Head, Vec<u8>)> {
    // Only review can look back. Compile revalidates the entire reference and
    // file closure against this immutable generation, including instance and epoch.
    ensure!(plain_entry(view)?.is_dir(), "expected a provider directory");
    let path = view.join(REF);
    ensure!(plain_entry(&path)?.is_file(), "expected a desk reference");
    let desk = decode_strict_json(&input(fs::File::open(path)?)?)?;
    let original = Head {
        instance: current.instance.clone(),
        epoch: current.epoch,
        generation: desk["generation"]
            .as_str()
            .context("missing generation")?
            .into(),
    };
    let state = &original;
    let result = compile(db, state, view)?;
    let op = json!({"op":"propose","object":result.object,"source":result.source});
    let proposed = selection::evaluate_stored(
        &snapshot_bytes(db, &state.generation)?,
        &serde_json::to_vec(&op)?,
    )?;
    let proposal = decode_strict_json(&proposed)?;
    Ok((
        original,
        serde_json::to_vec(&json!({"op":"preview","proposals":[proposal["proposal"]]}))?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_provider_build_and_review_are_pinned_to_the_fork() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let native = dir.path().join("native.db");
        let fork = dir.path().join("fork.db");
        let view = dir.path().join("view");
        let output = dir.path().join("built.wasm");
        let contract = bytes_digest(b"provider");
        let initial = json!({"authority":"native","policy":bytes_digest(b"policy"),"byte_limit":4096,
        "objects":{
            "api":{"source":"(module (func (export \"f\")))","contract":contract,"requires":{}},
            "widget":{"source":"(module)","contract":contract,"requires":{"api":contract}},
            "unrelated":{"source":"unrelated text","contract":contract,"requires":{}}
        }});
        let origin = run(&native, Action::Init, initial.to_string().as_bytes())?;
        let base = run(
            &native,
            Action::Fork {
                dest: fork.clone(),
                authority: "private".into(),
            },
            &[],
        )?;
        let desk = run(
            &fork,
            Action::Materialize {
                object: "widget".into(),
                dest: view.clone(),
            },
            &[],
        )?;
        assert_eq!(desk["generation"], base["generation"]);
        assert!(!desk.to_string().contains("source"));
        assert!(!view.join(filename("unrelated")).exists());
        let saved = dir.path().join("desk.json");
        fs::copy(view.join(REF), &saved)?;
        let reopen = || {
            run(
                &fork,
                Action::Reopen {
                    reference: saved.clone(),
                    dest: dir.path().join("other"),
                },
                &[],
            )
        };
        assert_eq!(reopen()?, desk);
        let edit = view.join(filename("widget"));
        let dependency = view.join(filename("api"));
        let build = || {
            run(
                &fork,
                Action::BuildView {
                    view: view.clone(),
                    output: output.clone(),
                },
                &[],
            )
        };
        let review = || {
            run(
                &fork,
                Action::ReviewView {
                    view: view.clone(),
                    evidence: bytes_digest(b"checks"),
                },
                &[],
            )
        };
        fs::write(&edit, r#"(module (import "unrelated" "f" (func)))"#)?;
        assert!(build().unwrap_err().to_string().contains("undeclared"));
        assert!(review().is_err());
        let source = r#"(module (import "api" "f" (func)) (func (export "run") call 0))"#;
        fs::write(&edit, source)?;
        fs::remove_file(&dependency)?;
        assert!(review().is_err());
        fs::write(&dependency, "(module)")?;
        assert!(review().is_err());
        fs::write(
            &dependency,
            initial["objects"]["api"]["source"].as_str().unwrap(),
        )?;
        fs::write(view.join("extra.wat"), "(module)")?;
        assert!(review().is_err());
        fs::remove_file(view.join("extra.wat"))?;
        let escape = run(
            &fork,
            Action::BuildView {
                view: view.clone(),
                output: view.join("inside.wasm"),
            },
            &[],
        )
        .unwrap_err();
        assert!(escape.to_string().contains("outside the view"));
        let built = build()?;
        assert_eq!(built["digest"], bytes_digest(&wat::parse_str(source)?));
        assert_eq!(fs::read(&output)?, wat::parse_str(source)?);
        let variant = review()?;
        assert!(!variant.to_string().contains("unrelated text"));
        let show = |path: &Path| run(path, Action::Show { generation: None }, &[]);
        assert_eq!(show(&fork)?["head"], base["generation"]);
        let receipt = run(
            &fork,
            Action::Accept {
                review: variant["review"].as_str().unwrap().into(),
                request: "edit".into(),
            },
            &[],
        )?;
        assert_eq!(receipt["status"], "accepted");
        assert!(reopen().unwrap_err().to_string().contains("stale"));
        assert_eq!(review()?["status"], "quarantined");
        assert_eq!(show(&native)?["head"], origin["generation"]);
        let file = dir.path().join("project.json");
        let export = run(&fork, Action::Export { dest: file.clone() }, &[])?;
        let offline = tempfile::tempdir()?;
        let restored = offline.path().join("offline.db");
        let archive = offline.path().join("copy.json");
        fs::copy(file, &archive)?;
        drop(dir);
        run(
            &restored,
            Action::Restore {
                archive,
                digest: export["digest"].as_str().unwrap().into(),
            },
            &[],
        )?;
        let current = show(&restored)?;
        assert_eq!(current["upstream"], origin["generation"]);
        assert_eq!(current["head"], receipt["generation"]);
        assert_eq!(
            current["snapshot"]["objects"]["unrelated"]["source"],
            initial["objects"]["unrelated"]["source"]
        );
        let reopened = offline.path().join("reopened");
        run(
            &restored,
            Action::Materialize {
                object: "widget".into(),
                dest: reopened.clone(),
            },
            &[],
        )?;
        let rebuilt = run(
            &restored,
            Action::BuildView {
                view: reopened.clone(),
                output: offline.path().join("built.wasm"),
            },
            &[],
        )?;
        assert_eq!(built["digest"], rebuilt["digest"]);
        run(&restored, Action::Revoke { epoch: 1 }, &[])?;
        let error = run(
            &restored,
            Action::BuildView {
                view: reopened,
                output: offline.path().join("stale.wasm"),
            },
            &[],
        )
        .unwrap_err();
        assert!(error.to_string().contains("stale"));
        Ok(())
    }
}
