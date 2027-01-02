//! Run in a private scratch directory, first with `edit`, then with `reopen`.
use loop_core::{
    document::{
        DocumentRights, DocumentStorage, Failure, MemoryDocument, Snapshot, apply_document_cas,
    },
    selection::{Refusal, evaluate_stored, snapshot_generation},
};
use serde_json::{Value, json};
use std::{env, fs};

fn initial() -> Value {
    let pin = format!("sha256:{}", "1".repeat(64));
    let view = json!({"contract": pin, "requires": {"title": pin}, "source": "read title"});
    json!({
        "authority": "studio", "policy": format!("sha256:{}", "0".repeat(64)), "byte_limit": 128,
        "objects": {
            "title": {"contract": pin, "requires": {}, "source": "Draft"},
            "outline": view, "preview": view
        }
    })
}

// Resolve each view's declared dependency against its own read of the accepted head.
fn read(head: &Snapshot, view: &str) -> (String, String, String) {
    let generation = snapshot_generation(head.source.as_bytes()).unwrap();
    let graph: Value = serde_json::from_str(&head.source).unwrap();
    let objects = &graph["objects"];
    let requires = objects[view]["requires"].as_object().unwrap();
    assert_eq!(requires.len(), 1);
    let key = requires.keys().next().unwrap();
    let id = format!("{}/{}", graph["authority"].as_str().unwrap(), key);
    let source = objects[key]["source"].as_str().unwrap();
    (id, generation, source.to_owned())
}

fn check_views(store: &MemoryDocument, generation: &str, source: &str) {
    let outline = read(&store.snapshot(), "outline");
    let preview = read(&store.snapshot(), "preview");
    assert_eq!(outline, preview);
    assert_eq!(
        outline,
        ("studio/title".into(), generation.into(), source.into())
    );
    println!("outline + preview: studio/title {generation}");
}

fn preview(base: &Snapshot, source: &str) -> (Value, Value) {
    let evaluate = |op: Value| -> Value {
        let result = evaluate_stored(base.source.as_bytes(), op.to_string().as_bytes()).unwrap();
        serde_json::from_slice(&result).unwrap()
    };
    let proposal = evaluate(json!({"op":"propose", "object":"title", "source":source}));
    let op = json!({"op":"preview", "proposals":[proposal["proposal"]]});
    let result = evaluate(op.clone());
    assert_eq!(result["status"], "preview");
    assert_eq!(result["affected"], json!(["outline", "preview", "title"]));
    assert_eq!(result["candidate"]["objects"]["title"]["source"], source);
    (op, result)
}

// The trusted host supplies rights. A preview alone cannot authorize a write.
fn commit(
    store: &MemoryDocument,
    rights: DocumentRights,
    base: &Snapshot,
    review: &Value,
) -> Result<Snapshot, Failure> {
    if !rights.write {
        return Err(Failure::Denied);
    }
    let candidate = review["candidate"].to_string();
    store.transact(&mut |head| apply_document_cas(head, Some((&base.revision, &candidate))))
}

fn main() {
    let mut graph = initial();
    let store = MemoryDocument::new(graph.to_string()).unwrap();
    let base = store.snapshot();
    let (_, reviewed) = preview(&base, "Approved");
    let generation = reviewed["generation"].as_str().unwrap();
    match env::args().nth(1).as_deref() {
        Some("edit") => {
            let original = snapshot_generation(base.source.as_bytes()).unwrap();
            check_views(&store, &original, "Draft");
            assert_ne!(original, generation);
            graph["objects"]["outline"]["requires"]["title"] = graph["policy"].clone();
            assert!(matches!(
                snapshot_generation(graph.to_string().as_bytes()),
                Err(Refusal::Contract { consumer, object, .. })
                    if consumer == "outline" && object == "title"
            ));
            let (op, competing) = preview(&base, "Late");
            assert_eq!(
                commit(&store, DocumentRights::VIEWER, &base, &reviewed),
                Err(Failure::Denied)
            );
            assert_eq!(store.snapshot(), base);
            let accepted = commit(&store, DocumentRights::EDITOR, &base, &reviewed).unwrap();
            assert!(matches!(
                evaluate_stored(accepted.source.as_bytes(), op.to_string().as_bytes()),
                Err(Refusal::Stale { expected, observed, .. })
                    if expected == original && observed == generation
            ));
            assert_eq!(
                commit(&store, DocumentRights::EDITOR, &base, &competing),
                Err(Failure::Conflict(accepted.clone()))
            );
            assert_eq!(store.snapshot(), accepted);
            check_views(&store, generation, "Approved");
            fs::write("accepted.json", accepted.source).unwrap();
        }
        Some("reopen") => {
            // Recompute the expected generation independently of the saved bytes.
            let reopened =
                MemoryDocument::new(fs::read_to_string("accepted.json").unwrap()).unwrap();
            check_views(&reopened, generation, "Approved");
        }
        _ => panic!("expected edit or reopen"),
    }
}
