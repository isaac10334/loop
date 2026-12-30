// Compiled once against guest WIT records and once against native host records.
use super::{TaskGraph, TaskNode, WorkspaceContext};

pub fn plan(ctx: WorkspaceContext) -> Result<TaskGraph, String> {
    if ctx.workspace_name.trim().is_empty() {
        return Err("workspace-name must not be empty".into());
    }
    let graph = |tasks| TaskGraph {
        format: "loop-task-dag-v1".into(),
        graph_id: format!("{}-dogfood", ctx.workspace_name),
        tasks,
    };
    if ctx.js_runtime == "wit-oracle" {
        let project = "examples/moonbit-check";
        let binary = format!("{project}/target/good.wasm");
        let cases = format!("{project}/cases.json");
        return Ok(graph(vec![TaskNode {
            id: "wit-oracle".into(),
            description: "Check the prepared MoonBit Component against independent cases".into(),
            tool_id: "loop".into(),
            args: [
                "oracle",
                &binary,
                "--project",
                project,
                "--cases",
                &cases,
                "--json",
            ]
            .into_iter()
            .map(String::from)
            .collect(),
            working_dir: ".".into(),
            deps: vec![],
            inputs: vec![
                binary,
                cases,
                format!("{project}/loop.toml"),
                format!("{project}/component/wit/contract.wit"),
            ],
            outputs: vec!["out/wit-oracle.json".into()],
            network_allowed: false,
        }]));
    }
    let (tool, args) = match ctx.js_runtime.as_str() {
        "bun-workbench" => {
            let test = "site/workbench/object-report.test.ts";
            return Ok(graph(vec![TaskNode {
                id: "workbench-report-tests".into(),
                description: "Test workbench object reports and panel".into(),
                tool_id: "bun".into(),
                args: vec!["test".into(), test.into()],
                working_dir: ".".into(),
                deps: vec![],
                inputs: [
                    "package.json",
                    "tsconfig.json",
                    "site/workbench/object-panel.ts",
                    "site/workbench/object-report.ts",
                    test,
                ]
                .into_iter()
                .map(String::from)
                .collect(),
                outputs: vec!["out/workbench-report-tests.json".into()],
                network_allowed: false,
            }]));
        }
        "bun" | "bun-legacy" | "bun-workspace" | "bun-cli" | "bun-cli-legacy" => {
            ("bun", vec!["test", "packages/workspace"])
        }
        "node-pnpm" => ("pnpm", vec!["--filter", "@loop-kit/workspace", "test"]),
        "node" => ("node", vec!["scripts/check-workspace-snapshot.mjs"]),
        other => {
            return Err(format!(
                "unsupported js-runtime '{other}' (expected bun, bun-cli, bun-cli-legacy, bun-workspace, bun-workbench, bun-legacy, wit-oracle, node or node-pnpm)"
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
    if matches!(ctx.js_runtime.as_str(), "bun-cli" | "bun-cli-legacy") {
        js.deps.clear();
        let mut build = TaskNode {
            id: "build-cli".into(),
            description: "Build the next CLI with prepared SDK assets and locked dependencies"
                .into(),
            tool_id: "cargo".into(),
            args: ["build", "--frozen", "-p", "loop-cli", "--bin", "loop"]
                .into_iter()
                .map(String::from)
                .collect(),
            working_dir: ".".into(),
            deps: vec![js.id.clone()],
            inputs: [
                "Cargo.toml",
                "Cargo.lock",
                "rust-toolchain.toml",
                ".cargo/config.toml",
                "crates",
            ]
            .into_iter()
            .map(String::from)
            .collect(),
            outputs: vec!["out/build-cli.json".into()],
            network_allowed: false,
        };
        if ctx.js_runtime == "bun-cli-legacy" {
            js.inputs = vec!["loop-attempt.json".into()];
            build.inputs = js.inputs.clone();
        }
        return Ok(graph(vec![js, build]));
    }
    if ctx.js_runtime == "bun-workspace" {
        js.deps.clear();
        return Ok(graph(vec![js]));
    }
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
    Ok(graph(vec![rust, js]))
}

#[test]
fn workbench_runs_only_report_tests() {
    let graph = plan(WorkspaceContext {
        workspace_name: "loop".into(),
        root_digest: String::new(),
        platform: "windows-x86_64".into(),
        js_runtime: "bun-workbench".into(),
    })
    .unwrap();
    let [task] = graph.tasks.as_slice() else {
        panic!("expected one workbench task");
    };
    assert_eq!(task.id, "workbench-report-tests");
    assert_eq!(task.tool_id, "bun");
    assert_eq!(task.args, ["test", "site/workbench/object-report.test.ts"]);
    assert_eq!(task.working_dir, ".");
    assert!(task.deps.is_empty());
    assert!(!task.network_allowed);
    assert_eq!(task.outputs, ["out/workbench-report-tests.json"]);
    assert_eq!(
        task.inputs,
        [
            "package.json",
            "tsconfig.json",
            "site/workbench/object-panel.ts",
            "site/workbench/object-report.ts",
            "site/workbench/object-report.test.ts",
        ]
    );
}
