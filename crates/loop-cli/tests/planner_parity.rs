//! Explicit proof: build the locked guest first. Missing guest must not pass.
use loop_core::task_dag::{TaskGraph, TaskNode, WorkspaceContext, plan_dag};
use loop_core::toolchain::bytes_digest;
use loop_host::task_dag::TaskPlannerComponent;

#[path = "../../../contracts/workspace-dag/repo-dag-planner/src/recipe.rs"]
mod embedded;

#[test]
#[ignore = "requires built wasm32-wasip2 guest; run scripts/test-repo-dogfood.ps1"]
fn embedded_and_component_plans_match() {
    let bytes = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"),"/../../contracts/workspace-dag/repo-dag-planner/target/wasm32-wasip2/release/loop_repo_dag_planner.wasm")).unwrap();
    let pin = bytes_digest(&bytes);
    assert!(TaskPlannerComponent::compile_verified(&bytes, &bytes_digest(b"different")).is_err());
    let component = TaskPlannerComponent::compile_verified(&bytes, &pin).unwrap();
    for (name, runtime) in [
        ("loop", "bun"),
        ("loop", "bun-legacy"),
        ("loop", "bun-cli"),
        ("loop", "bun-cli-legacy"),
        ("loop", "bun-workbench"),
        ("loop", "bun-workspace"),
        ("loop", "wit-oracle"),
        ("loop", "node-pnpm"),
        ("loop", "node"),
        (" ", "bun"),
        ("loop", "unknown"),
    ] {
        let ctx = WorkspaceContext {
            workspace_name: name.into(),
            root_digest: bytes_digest(b"fixture"),
            platform: "windows-x86_64".into(),
            js_runtime: runtime.into(),
        };
        let actual = component.plan(&ctx);
        match embedded::plan(ctx.clone()) {
            Ok(graph) => {
                let actual = actual.unwrap();
                assert_eq!(actual, graph);
                let plan = plan_dag(graph).unwrap();
                assert_eq!(plan_dag(actual).unwrap(), plan);
                assert_eq!(plan_dag(component.plan(&ctx).unwrap()).unwrap(), plan);
                let expected: &[&str] = match runtime {
                    "bun-cli" | "bun-cli-legacy" => &["ts-workspace-conformance", "build-cli"],
                    "bun-workbench" => &["workbench-report-tests"],
                    "bun-workspace" => &["ts-workspace-conformance"],
                    "wit-oracle" => &["wit-oracle"],
                    _ => &["rust-core-wasm-check", "ts-workspace-conformance"],
                };
                assert_eq!(plan.order, expected);
                eprintln!("{runtime} {}", plan.graph_digest);
            }
            Err(message) => assert_eq!(
                actual.unwrap_err().to_string(),
                format!("E_PLANNER_REJECTED: {message}")
            ),
        }
    }
}
