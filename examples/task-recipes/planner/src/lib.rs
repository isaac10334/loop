wit_bindgen::generate!({ path: "wit", world: "task-planner" });
use loopkit::workspace_dag::task_dag::TaskNode;
struct Suite;
impl Guest for Suite {
    fn plan(ctx: WorkspaceContext) -> Result<TaskGraph, String> {
        if ctx.js_runtime != "bun" {
            return Err("requires the bun profile".into());
        }
        Ok(TaskGraph {
            format: "loop-task-dag-v1".into(),
            graph_id: "library-checks".into(),
            tasks: vec![TaskNode {
                id: "examples".into(),
                description: if cfg!(feature = "test-oversize") {
                    "x".repeat(1024 * 1024)
                } else {
                    "Test the public examples".into()
                },
                tool_id: "bun".into(),
                args: vec!["test".into(), "src/suite.test.ts".into()],
                working_dir: ".".into(),
                deps: vec![],
                inputs: vec!["package.json".into(), "src".into()],
                outputs: vec!["out/examples.json".into()],
                network_allowed: false,
            }],
        })
    }
}
export!(Suite);
