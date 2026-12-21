//! One portable recipe. The extension compiles tests as well as the library.
//! The planner never receives a filesystem, process or registry handle.
wit_bindgen::generate!({ path: "wit", world: "task-planner" });
use loopkit::workspace_dag::task_dag::TaskNode;

struct Project;
impl Guest for Project {
    fn plan(ctx: WorkspaceContext) -> Result<TaskGraph, String> {
        let (description, args, inputs) = match ctx.js_runtime.as_str() {
            "check" => {
                let mut args = vec![
                    "check",
                    "--manifest-path",
                    "sample/Cargo.toml",
                    "--offline",
                    "--locked",
                ];
                if cfg!(feature = "extended") {
                    args.push("--tests");
                }
                (
                    "Check project",
                    args,
                    vec!["sample/src", "sample/Cargo.toml", "sample/Cargo.lock"],
                )
            }
            "native" => (
                "Build the Windows conversion utility",
                vec![
                    "rustc",
                    "--manifest-path",
                    "sample/Cargo.toml",
                    "--release",
                    "--offline",
                    "--locked",
                    "--bin",
                    "unit-conversion",
                    "--",
                    "-C",
                    "link-arg=/Brepro",
                ],
                vec!["sample/src", "sample/Cargo.toml", "sample/Cargo.lock"],
            ),
            "browser" => (
                "Build the portable browser application",
                vec![
                    "build",
                    "--manifest-path",
                    "filter/Cargo.toml",
                    "--release",
                    "--offline",
                    "--locked",
                    "--target",
                    "wasm32-wasip2",
                ],
                vec![
                    "filter/app.rs",
                    "filter/Cargo.toml",
                    "filter/Cargo.lock",
                    "filter/wit",
                    "filter/warm",
                    "filter/cool",
                    "filter/provider.rs",
                ],
            ),
            "upgrade" => (
                "Build a candidate planner without activating it",
                vec![
                    "build",
                    "--target",
                    "wasm32-wasip2",
                    "--release",
                    "--features",
                    "extended",
                    "--offline",
                    "--locked",
                ],
                vec!["src", "wit", "Cargo.toml", "Cargo.lock"],
            ),
            _ => return Err("unsupported profile".into()),
        };
        let id = ctx.js_runtime;
        let outputs = match id.as_str() {
            "native" => vec!["sample/target/release/unit-conversion.exe".to_owned()],
            "browser" => vec!["filter/target/wasm32-wasip2/release/filter_app.wasm".to_owned()],
            "upgrade" => vec![
                format!("out/{id}.json"),
                "target/wasm32-wasip2/release/project_planner.wasm".to_owned(),
            ],
            _ => vec![format!("out/{id}.json")],
        };
        Ok(TaskGraph {
            format: "loop-task-dag-v1".into(),
            graph_id: "project".into(),
            tasks: vec![TaskNode {
                id,
                description: description.into(),
                tool_id: "cargo".into(),
                args: args.into_iter().map(String::from).collect(),
                working_dir: ".".into(),
                deps: vec![],
                inputs: inputs.into_iter().map(String::from).collect(),
                outputs,
                network_allowed: false,
            }],
        })
    }
}
export!(Project);
