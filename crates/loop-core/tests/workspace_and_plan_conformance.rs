//! Rust conformance runner for `conformance/workspace-and-plan@1.0/vectors.json`.
//!
//! Verifies that `loop_core::workspace` and `loop_core::host_plan` produce exact,
//! deterministic SHA-256 digests and topological plugin ordering matching TypeScript.

use loop_core::host_plan::{InertConfig, ResolutionInputs, canonical_host_json, resolve_host_plan};
use loop_core::workspace::{
    BuildRecipeSpec, GitProjection, PinnedAssetReference, create_build_recipe,
    create_change_request, create_source_snapshot, validate_source_path, verify_source_snapshot,
};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Suite {
    schema_version: u32,
    contract: String,
    source_snapshots: Vec<SnapshotVector>,
    build_recipes: Vec<RecipeVector>,
    change_requests: Vec<ChangeVector>,
    host_plans: Vec<HostPlanVector>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotVector {
    files: BTreeMap<String, String>,
    dependencies: Vec<PinnedAssetReference>,
    invalid_paths: Vec<String>,
    expected_digest: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecipeVector {
    spec: BuildRecipeSpec,
    expected_digest: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChangeVector {
    base_files: BTreeMap<String, String>,
    next_files: BTreeMap<String, String>,
    projection: GitProjection,
    expected_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostPlanVector {
    config: InertConfig,
    inputs: ResolutionInputs,
    expected_plugin_order: Vec<String>,
    expected_plan_id: String,
}

#[test]
fn executes_workspace_and_host_plan_vectors() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let path = manifest_dir.join("../../conformance/workspace-and-plan@1.0/vectors.json");
    let raw = std::fs::read_to_string(&path).expect("read vectors");
    let suite: Suite = serde_json::from_str(&raw).expect("parse vectors");
    assert_eq!(suite.schema_version, 1);
    assert_eq!(suite.contract, "workspace-and-plan");

    for v in suite.source_snapshots {
        for bad in &v.invalid_paths {
            assert!(
                validate_source_path(bad).is_err(),
                "expected invalid: {bad}"
            );
        }
        let snap = create_source_snapshot(v.files.clone(), v.dependencies.clone()).unwrap();
        assert_eq!(snap.dependencies[0].asset_id, "tool:alpha");
        assert_eq!(snap.digest, v.expected_digest);
        assert_eq!(verify_source_snapshot(&snap).unwrap().digest, snap.digest);
        // Tampering breaks verification
        let mut tampered = snap.clone();
        tampered.digest = format!("sha256:{}", "0".repeat(64));
        assert!(verify_source_snapshot(&tampered).is_err());
    }

    for v in suite.build_recipes {
        let recipe = create_build_recipe(v.spec).unwrap();
        assert_eq!(recipe.outputs, vec!["dist/a.wasm", "dist/z.wasm"]);
        assert_eq!(recipe.digest, v.expected_digest);
    }

    for v in suite.change_requests {
        let base = create_source_snapshot(v.base_files, vec![]).unwrap();
        let next = create_source_snapshot(v.next_files, vec![]).unwrap();
        let req = create_change_request(&base, &next, v.projection).unwrap();
        assert_eq!(req.changes.len(), 2);
        assert_eq!(req.changes[0].path, "packages/app/a.ts");
        assert_eq!(req.changes[1].path, "packages/app/b.ts");
        assert!(req.changes[1].expected.is_none());
        assert_eq!(req.id, v.expected_id);
    }

    for v in suite.host_plans {
        let plan = resolve_host_plan(&v.config, &v.inputs).unwrap();
        let order: Vec<String> = plan.plugins.iter().map(|p| p.key.clone()).collect();
        assert_eq!(order, v.expected_plugin_order);
        assert_eq!(plan.plan_id, v.expected_plan_id);

        // Changing provenance must not change planId
        let mut inputs2 = v.inputs.clone();
        inputs2.provenance = serde_json::json!({"different": true});
        let plan2 = resolve_host_plan(&v.config, &inputs2).unwrap();
        assert_eq!(plan.plan_id, plan2.plan_id);

        // Canonical JSON sorts object keys deterministically
        let c1 = canonical_host_json(&serde_json::json!({"b": 2, "a": 1})).unwrap();
        let c2 = canonical_host_json(&serde_json::json!({"a": 1, "b": 2})).unwrap();
        assert_eq!(c1, r#"{"a":1,"b":2}"#);
        assert_eq!(c1, c2);
    }
}
