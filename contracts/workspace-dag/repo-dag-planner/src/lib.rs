//! Real Rust-authored Wasm Component task planner for dogfooding Loop's
//! repository workflow (`loopkit:workspace-dag@0.1.0/task-planner`).
//! The recipe is also compiled into the native differential test.

wit_bindgen::generate!({
    path: "../wit",
    world: "task-planner",
});

use loopkit::workspace_dag::task_dag::TaskNode;
mod recipe;
struct RepoDagPlanner;

impl Guest for RepoDagPlanner {
    fn plan(ctx: WorkspaceContext) -> Result<TaskGraph, String> {
        recipe::plan(ctx)
    }
}

export!(RepoDagPlanner);
