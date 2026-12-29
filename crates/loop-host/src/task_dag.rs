//! Sandboxed Wasm Component host for code-defined `task-planner` DAGs
//! (`loop:workspace-toolchain@0.1.0/task-planner`).
//!
//! Instantiates planner components with fuel limits, memory limits, and an empty
//! `WasiCtx` (zero preopened directories, zero inherited environment, zero
//! network sockets, zero process authority).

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
        let sha256 = bytes_digest(bytes);
        let mut config = Config::new();
        config
            .consume_fuel(true)
            .wasm_component_model_async(false)
            .cranelift_opt_level(wasmtime::OptLevel::None);
        let engine = Engine::new(&config)?;
        let component = Component::from_binary(&engine, bytes)
            .context("E_PLANNER_COMPONENT: expected a valid binary Wasm Component")?;
        Ok(Self {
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
            .build();
        // Empty WasiCtx: no preopens, no env, no stdin/stdout inheritance, no network.
        let wasi = WasiCtxBuilder::new().build();
        let state = PlannerState {
            wasi,
            table: ResourceTable::new(),
            limits,
        };
        let mut store = Store::new(&self.engine, state);
        store.limiter(|s| &mut s.limits);
        store.set_fuel(10_000_000)?;

        let mut linker = Linker::new(&self.engine);
        wasmtime_wasi::p2::add_to_linker_sync(&mut linker)?;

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
