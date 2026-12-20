// Compiled once against guest WIT records and once against native host records.
use super::{TaskGraph, TaskNode, WorkspaceContext};

pub fn plan(ctx: WorkspaceContext) -> Result<TaskGraph, String> {
    if ctx.workspace_name.trim().is_empty() {
        return Err("workspace-name must not be empty".into());
    }
    let (tool, args) = match ctx.js_runtime.as_str() {
        "bun" | "bun-legacy" => ("bun", vec!["test", "packages/workspace"]),
        "node-pnpm" => ("pnpm", vec!["--filter", "@loop-kit/workspace", "test"]),
        "node" => ("node", vec!["scripts/check-workspace-snapshot.mjs"]),
        other => {
            return Err(format!(
                "unsupported js-runtime '{other}' (expected 'bun', 'node' or 'node-pnpm')"
            ));
        }
    };
    let mut rust = TaskNode {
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
            "crates/loop-core/src",
        ]
        .into_iter()
        .map(String::from)
        .collect(),
        outputs: vec!["out/rust-core-wasm-check.json".into()],
        network_allowed: false,
    };
    let mut js = TaskNode {
        id: "ts-workspace-conformance".into(),
        description: format!(
            "Run @loop-kit/workspace conformance suite via {}",
            ctx.js_runtime
        ),
        tool_id: tool.into(),
        args: args.into_iter().map(String::from).collect(),
        working_dir: ".".into(),
        deps: vec![rust.id.clone()],
        inputs: ["package.json", "packages/workspace"]
            .into_iter()
            .map(String::from)
            .collect(),
        outputs: vec!["out/ts-workspace-conformance.json".into()],
        network_allowed: false,
    };
    if ctx.js_runtime == "bun-legacy" {
        // 0.2.0 accepts regular files only. The trusted launcher writes a
        // per-attempt inventory in the isolated build view, never in source.
        rust.inputs = vec!["loop-attempt.json".into()];
        js.inputs = rust.inputs.clone();
    }
    if tool == "node" {
        js.inputs.extend(
            [
                "scripts/check-workspace-snapshot.mjs",
                "packages/workspace/dist/index.js",
                "packages/workspace/dist/source.js",
                "packages/workspace/dist/foreground.js",
                "packages/workspace/dist/build-recipe.js",
            ]
            .into_iter()
            .map(String::from),
        );
    }
    Ok(TaskGraph {
        format: "loop-task-dag-v1".into(),
        graph_id: format!("{}-dogfood", ctx.workspace_name),
        tasks: vec![rust, js],
    })
}
