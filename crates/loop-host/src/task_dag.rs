//! Sandboxed Wasm Component host for code-defined `task-planner` DAGs
//! (`loop:workspace-toolchain@0.1.0/task-planner`).
//!
//! Ordinary planners run with fuel limits, memory limits, and an empty
//! `WasiCtx` (zero preopened directories, zero inherited environment, zero
//! network sockets, zero process authority). Deterministic planners have no imports.

use anyhow::{Result, bail, ensure};
use loop_core::task_dag::{TaskGraph, TaskNode, WorkspaceContext};
use loop_core::toolchain::bytes_digest;
use wasmtime::component::{Component, Linker, ResourceTable};
use wasmtime::error::Context as WasmtimeContext;
use wasmtime::{Config, Engine, Store, StoreLimits, StoreLimitsBuilder};
use wasmtime_wasi::{WasiCtx, WasiCtxBuilder, WasiCtxView, WasiView};

#[allow(missing_docs)]
mod bindings {
    wasmtime::component::bindgen!({
        path: "wit/workspace-dag",
        world: "task-planner",
    });
}

struct PlannerState {
    wasi: WasiCtx,
    table: ResourceTable,
    limits: StoreLimits,
}

impl WasiView for PlannerState {
    fn ctx(&mut self) -> WasiCtxView<'_> {
        WasiCtxView {
            ctx: &mut self.wasi,
            table: &mut self.table,
        }
    }
}

/// Compiled, digest-recorded Wasm Component implementing `world task-planner`.
pub struct TaskPlannerComponent {
    engine: Engine,
    component: Component,
    sha256: String,
    deterministic: bool,
}

impl TaskPlannerComponent {
    /// Load the operator-selected local recipe planner under the same byte
    /// budget during capture and execution review. Never infer trust from a
    /// package's copy of its own digest.
    pub fn open_verified(path: &std::path::Path, expected_sha256: &str) -> Result<Self> {
        let bytes = crate::profile::read(path, 8 * 1024 * 1024)?;
        Self::compile_verified(&bytes, expected_sha256)
    }

    /// Compile binary Wasm Component bytes and record their exact SHA-256 digest.
    pub fn compile(bytes: &[u8]) -> Result<Self> {
        Self::compile_profile(bytes, bytes_digest(bytes), false)
    }

    /// Admit a pinned, import-free planner for local deterministic actions.
    /// The pin comes from the host. A returned graph still requires DAG validation
    /// and separate host authorization for every operation it describes.
    pub fn compile_deterministic(bytes: &[u8], expected_sha256: &str) -> Result<Self> {
        ensure!(
            bytes.len() <= 8 * 1024 * 1024,
            "E_PLANNER_SIZE: exceeds 8 MiB"
        );
        let sha256 = bytes_digest(bytes);
        ensure!(sha256 == expected_sha256, "E_PLANNER_DIGEST_MISMATCH");
        Self::compile_profile(bytes, sha256, true)
    }

    /// Whether this instance was admitted under the deterministic profile.
    pub fn is_deterministic(&self) -> bool {
        self.deterministic
    }

    fn compile_profile(bytes: &[u8], sha256: String, deterministic: bool) -> Result<Self> {
        let mut config = Config::new();
        config
            .consume_fuel(true)
            .wasm_component_model_async(false)
            .cranelift_opt_level(wasmtime::OptLevel::None);
        if deterministic {
            use wasmtime::WasmFeatures;
            config
                .wasm_features(
                    WasmFeatures::THREADS | WasmFeatures::SHARED_EVERYTHING_THREADS,
                    false,
                )
                .wasm_relaxed_simd(false)
                .cranelift_nan_canonicalization(true);
        }
        let engine = Engine::new(&config)?;
        let component = Component::from_binary(&engine, bytes)
            .context("E_PLANNER_COMPONENT: expected a valid binary Wasm Component")?;
        if deterministic {
            ensure!(
                component.component_type().imports(&engine).next().is_none(),
                "E_PLANNER_IMPORT: deterministic planner must be import-free"
            );
            bindings::TaskPlannerPre::new(
                Linker::<StoreLimits>::new(&engine).instantiate_pre(&component)?,
            )?;
        }
        Ok(Self {
            deterministic,
            engine,
            component,
            sha256,
        })
    }

    /// Verify exact `sha256:<64 hex>` digest before compiling the Wasm Component.
    pub fn compile_verified(bytes: &[u8], expected_sha256: &str) -> Result<Self> {
        let actual = bytes_digest(bytes);
        ensure!(
            actual == expected_sha256,
            "E_PLANNER_DIGEST_MISMATCH: expected {expected_sha256}, got {actual}"
        );
        Self::compile(bytes)
    }

    /// Exact `sha256:<64 hex>` digest of the compiled planner component bytes.
    pub fn sha256(&self) -> &str {
        &self.sha256
    }

    /// Invoke exported `plan(workspace-context) -> result<task-graph, string>` in
    /// a fresh, fuel- and memory-bounded sandbox with zero ambient authority.
    pub fn plan(&self, ctx: &WorkspaceContext) -> Result<TaskGraph> {
        let limits = StoreLimitsBuilder::new()
            .memory_size(16 * 1024 * 1024)
            .memories(2)
            .instances(16)
            .tables(8)
            .table_elements(8192)
            .trap_on_grow_failure(self.deterministic)
            .build();
        if self.deterministic {
            ensure!(
                [
                    &ctx.workspace_name,
                    &ctx.root_digest,
                    &ctx.platform,
                    &ctx.js_runtime
                ]
                .iter()
                .all(|s| s.len() <= 4096),
                "E_PLANNER_CONTEXT: field exceeds 4096 bytes"
            );
            let mut store = Store::new(&self.engine, limits);
            store.limiter(|limits| limits);
            // Charge nested lists and strings during canonical ABI lifting,
            // even when many fields alias the same guest memory.
            store.set_hostcall_fuel(1024 * 1024);
            return self.invoke(ctx, store, Linker::new(&self.engine));
        }
        // Empty WasiCtx: no preopens, no env, no stdin/stdout inheritance, no network.
        let wasi = WasiCtxBuilder::new().build();
        let state = PlannerState {
            wasi,
            table: ResourceTable::new(),
            limits,
        };
        let mut store = Store::new(&self.engine, state);
        store.limiter(|s| &mut s.limits);
        let mut linker = Linker::new(&self.engine);
        wasmtime_wasi::p2::add_to_linker_sync(&mut linker)?;

        self.invoke(ctx, store, linker)
    }

    fn invoke<T: 'static>(
        &self,
        ctx: &WorkspaceContext,
        mut store: Store<T>,
        linker: Linker<T>,
    ) -> Result<TaskGraph> {
        store.set_fuel(10_000_000)?;
        let instance = bindings::TaskPlanner::instantiate(&mut store, &self.component, &linker)?;
        let wit_ctx = bindings::loopkit::workspace_dag::task_dag::WorkspaceContext {
            workspace_name: ctx.workspace_name.clone(),
            root_digest: ctx.root_digest.clone(),
            platform: ctx.platform.clone(),
            js_runtime: ctx.js_runtime.clone(),
        };
        let result = instance.call_plan(&mut store, &wit_ctx)?;
        match result {
            Ok(graph) => Ok(TaskGraph {
                format: graph.format,
                graph_id: graph.graph_id,
                tasks: graph
                    .tasks
                    .into_iter()
                    .map(|t| TaskNode {
                        id: t.id,
                        description: t.description,
                        tool_id: t.tool_id,
                        args: t.args,
                        working_dir: t.working_dir,
                        deps: t.deps,
                        inputs: t.inputs,
                        outputs: t.outputs,
                        network_allowed: t.network_allowed,
                    })
                    .collect(),
            }),
            Err(msg) => bail!("E_PLANNER_REJECTED: {msg}"),
        }
    }
}

#[cfg(test)]
pub(crate) const TEST_PLANNER: &str = r#"(component
  (type $context (record (field "workspace-name" string) (field "root-digest" string)
    (field "platform" string) (field "js-runtime" string)))
  (export $ctx "workspace-context" (type $context))
  (type $task (record (field "id" string) (field "description" string) (field "tool-id" string)
    (field "args" (list string)) (field "working-dir" string) (field "deps" (list string))
    (field "inputs" (list string)) (field "outputs" (list string)) (field "network-allowed" bool)))
  (export $node "task-node" (type $task))
  (type $graph (record (field "format" string) (field "graph-id" string) (field "tasks" (list $node))))
  (export $result "task-graph" (type $graph))
  (core module $m
    (memory (export "mem") 1)
    (global $next (mut i32) (i32.const 256))
    (func (export "realloc") (param i32 i32 i32 i32) (result i32)
      global.get $next global.get $next local.get 3 i32.add global.set $next)
    ;; Success, graph header at 4, task at 32, input and output strings at 104/112.
    (data (i32.const 4) "\80\00\00\00\10\00\00\00\90\00\00\00\01\00\00\00\20\00\00\00\01\00\00\00")
    (data (i32.const 32) "\90\00\00\00\01\00\00\00")
    (data (i32.const 48) "\91\00\00\00\05\00\00\00")
    (data (i32.const 64) "\96\00\00\00\01\00\00\00")
    (data (i32.const 80) "\68\00\00\00\01\00\00\00\70\00\00\00\01\00\00\00")
    (data (i32.const 104) "\97\00\00\00\03\00\00\00\9a\00\00\00\0c\00\00\00")
    (data (i32.const 128) "loop-task-dag-v1arustc.srcresult.rmeta")
    (func (export "plan") (param i32 i32 i32 i32 i32 i32 i32 i32) (result i32)
      i32.const 0))
  (core instance $i (instantiate $m))
  (alias core export $i "mem" (core memory $mem))
  (alias core export $i "realloc" (core func $realloc))
  (func (export "plan") (param "ctx" $ctx) (result (result $result (error string)))
    (canon lift (core func $i "plan") (memory $mem) (realloc $realloc))))"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn deterministic(wat: &str) -> Result<TaskPlannerComponent> {
        let bytes = wat::parse_str(wat)?;
        TaskPlannerComponent::compile_deterministic(&bytes, &bytes_digest(&bytes))
    }

    fn context() -> WorkspaceContext {
        WorkspaceContext {
            workspace_name: "sample".into(),
            root_digest: bytes_digest(b"root"),
            platform: "test".into(),
            js_runtime: "bun".into(),
        }
    }

    #[test]
    fn deterministic_requires_a_pin_and_rejects_ambient_inputs() -> Result<()> {
        let bytes = wat::parse_str(TEST_PLANNER)?;
        assert!(!TaskPlannerComponent::compile(&bytes)?.is_deterministic());
        assert!(
            TaskPlannerComponent::compile_deterministic(&bytes, &bytes_digest(b"other")).is_err()
        );
        let error = deterministic(r#"(component (import "clock" (func)))"#)
            .err()
            .unwrap();
        assert!(error.to_string().contains("E_PLANNER_IMPORT"));
        assert!(
            deterministic(&TEST_PLANNER.replace(
                "(core module $m",
                "(core module $shared (memory 1 1 shared)) (core module $m"
            ))
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn deterministic_repeats_a_real_plan_and_bounds_context() -> Result<()> {
        let planner = deterministic(TEST_PLANNER)?;
        assert!(planner.is_deterministic());
        let mut ctx = context();
        let graph = planner.plan(&ctx)?;
        assert_eq!(graph, planner.plan(&ctx)?);
        let plan = loop_core::task_dag::plan_dag(graph)?;
        assert_eq!(plan.tasks["a"].outputs, ["result.rmeta"]);
        ctx.workspace_name = "a".repeat(4097);
        assert!(
            planner
                .plan(&ctx)
                .unwrap_err()
                .to_string()
                .contains("E_PLANNER_CONTEXT")
        );
        Ok(())
    }

    #[test]
    fn deterministic_limits_guest_execution_memory_and_result_lifting() -> Result<()> {
        for wat in [
            TEST_PLANNER.replace("i32.const 0))", "(loop br 0) unreachable))"),
            TEST_PLANNER.replace("(export \"mem\") 1", "(export \"mem\") 257"),
            // A valid pointer to a string larger than the host allocation budget.
            TEST_PLANNER
                .replace("(export \"mem\") 1", "(export \"mem\") 17")
                .replace(r"\80\00\00\00\10\00\00\00", r"\80\00\00\00\01\00\10\00"),
        ] {
            assert!(deterministic(&wat)?.plan(&context()).is_err());
        }
        Ok(())
    }
}
