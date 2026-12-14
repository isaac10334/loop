// Compiled once against guest WIT records and once against native host records.
use super::{TaskGraph, TaskNode, WorkspaceContext};

pub fn plan(ctx: WorkspaceContext) -> Result<TaskGraph, String> {
    if ctx.workspace_name.trim().is_empty() {
        return Err("workspace-name must not be empty".into());
    }
    let (tool, args) = match ctx.js_runtime.as_str() {
        "bun" => ("bun", vec!["test", "packages/workspace"]),
        "node-pnpm" => ("pnpm", vec!["--filter", "@loop-kit/workspace", "test"]),
        other => {
            return Err(format!(
                "unsupported js-runtime '{other}' (expected 'bun' or 'node-pnpm')"
            ));
        }
    };
    let rust = TaskNode {
        id: "rust-core-wasm-check".into(),
        description: "Check portable crates/loop-core against wasm32-wasip2 target".into(),
        tool_id: "cargo".into(),
        args: [
            "check",
            "--locked",
            "-p",
            "loop-core",
            "--target",
            "wasm32-wasip2",
        ]
        .into_iter()
        .map(String::from)
        .collect(),
        working_dir: ".".into(),
        deps: vec![],
        inputs: [
            "Cargo.toml",
            "Cargo.lock",
            "crates/loop-core/Cargo.toml",
            "crates/loop-core/src/lib.rs",
            "crates/loop-core/src/toolchain.rs",
            "crates/loop-core/src/task_dag.rs",
        ]
        .into_iter()
        .map(String::from)
        .collect(),
        outputs: vec!["out/rust-core-wasm-check.json".into()],
        network_allowed: false,
    };
    let js = TaskNode {
        id: "ts-workspace-conformance".into(),
        description: format!(
            "Run @loop-kit/workspace conformance suite via {}",
            ctx.js_runtime
        ),
        tool_id: tool.into(),
        args: args.into_iter().map(String::from).collect(),
        working_dir: ".".into(),
        deps: vec![rust.id.clone()],
        inputs: [
            "package.json",
            "packages/workspace/package.json",
            "packages/workspace/src/index.ts",
            "packages/workspace/src/build-recipe.ts",
        ]
        .into_iter()
        .map(String::from)
        .collect(),
        outputs: vec!["out/ts-workspace-conformance.json".into()],
        network_allowed: false,
    };
    Ok(TaskGraph {
        format: "loop-task-dag-v1".into(),
        graph_id: format!("{}-dogfood", ctx.workspace_name),
        tasks: vec![rust, js],
    })
}
