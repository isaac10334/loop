//! Real Rust-authored Wasm Component task planner for dogfooding Loop's
//! repository workflow (`loopkit:workspace-dag@0.1.0/task-planner`).
//!
//! Produces a deterministic multi-target DAG covering:
//! 1. `rust-core-wasm-check`: verifies `crates/loop-core` compiles cleanly for
//!    `wasm32-wasip2` using the pinned `cargo` toolchain capability.
//! 2. `ts-workspace-conformance` (depends on `rust-core-wasm-check`): verifies
//!    `@loop-kit/workspace` conformance tests, runtime/PM-agnostic across
//!    `bun` and `node-pnpm`.
//!
//! No YAML/Starlark DSL and no arbitrary shell strings.

wit_bindgen::generate!({
    path: "../wit",
    world: "task-planner",
});

use loopkit::workspace_dag::task_dag::TaskNode;

struct RepoDagPlanner;

impl Guest for RepoDagPlanner {
    fn plan(ctx: WorkspaceContext) -> Result<TaskGraph, String> {
        if ctx.workspace_name.trim().is_empty() {
            return Err("workspace-name must not be empty".to_string());
        }

        let (js_tool, js_args) = match ctx.js_runtime.as_str() {
            "bun" => (
                "bun".to_string(),
                vec!["test".to_string(), "packages/workspace".to_string()],
            ),
            "node-pnpm" => (
                "pnpm".to_string(),
                vec![
                    "--filter".to_string(),
                    "@loop-kit/workspace".to_string(),
                    "test".to_string(),
                ],
            ),
            other => {
                return Err(format!(
                    "unsupported js-runtime '{other}' (expected 'bun' or 'node-pnpm')"
                ));
            }
        };

        let rust_core_task = TaskNode {
            id: "rust-core-wasm-check".to_string(),
            description: "Check portable crates/loop-core against wasm32-wasip2 target".to_string(),
            tool_id: "cargo".to_string(),
            args: vec![
                "check".to_string(),
                "--locked".to_string(),
                "-p".to_string(),
                "loop-core".to_string(),
                "--target".to_string(),
                "wasm32-wasip2".to_string(),
            ],
            working_dir: ".".to_string(),
            deps: vec![],
            inputs: vec![
                "Cargo.toml".to_string(),
                "Cargo.lock".to_string(),
                "crates/loop-core/Cargo.toml".to_string(),
                "crates/loop-core/src/lib.rs".to_string(),
                "crates/loop-core/src/toolchain.rs".to_string(),
                "crates/loop-core/src/task_dag.rs".to_string(),
            ],
            outputs: vec!["out/rust-core-wasm-check.json".to_string()],
            network_allowed: false,
        };

        let ts_conformance_task = TaskNode {
            id: "ts-workspace-conformance".to_string(),
            description: format!(
                "Run @loop-kit/workspace conformance suite via {}",
                ctx.js_runtime
            ),
            tool_id: js_tool,
            args: js_args,
            working_dir: ".".to_string(),
            deps: vec!["rust-core-wasm-check".to_string()],
            inputs: vec![
                "package.json".to_string(),
                "packages/workspace/package.json".to_string(),
                "packages/workspace/src/index.ts".to_string(),
                "packages/workspace/src/build-recipe.ts".to_string(),
            ],
            outputs: vec!["out/ts-workspace-conformance.json".to_string()],
            network_allowed: false,
        };

        Ok(TaskGraph {
            format: "loop-task-dag-v1".to_string(),
            graph_id: format!("{}-dogfood", ctx.workspace_name),
            tasks: vec![rust_core_task, ts_conformance_task],
        })
    }
}

export!(RepoDagPlanner);
