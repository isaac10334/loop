//! One portable recipe. The extension compiles tests as well as the library.
//! The planner never receives a filesystem, process or registry handle.
wit_bindgen::generate!({ path: "wit", world: "task-planner" });
use loopkit::workspace_dag::task_dag::TaskNode;

struct Project;
impl Guest for Project {
    fn plan(ctx: WorkspaceContext) -> Result<TaskGraph, String> {
        let check = ctx.js_runtime == "check";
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
        let mut outputs = vec![format!("out/{id}.json")];
        if !check {
            outputs.push("target/wasm32-wasip2/release/project_planner.wasm".to_owned());
        }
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
