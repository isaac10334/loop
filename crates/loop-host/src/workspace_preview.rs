//! Import-free workspace previews. Returned plans are data and grant no authority.

use anyhow::{Result, ensure};
use loop_core::toolchain::bytes_digest;
use loop_core::workspace_preview::{MAX_RECEIPT, Receipt, Refusal, Reply, Request};
use wasmtime::component::{Component, Linker};
use wasmtime::{Config, Engine, Store, StoreLimits, StoreLimitsBuilder};

#[allow(missing_docs)]
mod bindings {
    wasmtime::component::bindgen!({
        path: "wit/workspace-engine",
        world: "workspace-engine",
    });
}
use bindings::exports::loopkit::workspace_engine::preview_api as wit;

const MAX_COMPONENT: usize = 8 * 1024 * 1024;
const INTERFACE: &str = "loopkit:workspace-engine/preview-api@0.1.0";

/// A digest-pinned workspace Component. Only compiled code is shared between calls.
pub struct WorkspaceEngine {
    prepared: bindings::WorkspaceEnginePre<StoreLimits>,
    sha256: String,
}

fn metered_engine() -> Result<Engine> {
    let mut config = Config::new();
    config
        .consume_fuel(true)
        .wasm_component_model_async(false)
        .cranelift_opt_level(wasmtime::OptLevel::None);
    Ok(Engine::new(&config)?)
}

impl WorkspaceEngine {
    /// Verify an independently supplied `sha256:<64 lowercase hex>` pin before
    /// compiling binary Component bytes. Even unused imports are forbidden.
    pub fn compile_verified(bytes: &[u8], expected_sha256: &str) -> Result<Self> {
        ensure!(
            bytes.len() <= MAX_COMPONENT,
            "workspace Component exceeds 8 MiB"
        );
        let sha256 = bytes_digest(bytes);
        ensure!(
            sha256 == expected_sha256,
            "workspace Component digest mismatch"
        );
        let engine = metered_engine()?;
        let component = Component::from_binary(&engine, bytes)?;
        ensure!(
            component.component_type().imports(&engine).next().is_none(),
            "workspace Component must be import-free"
        );
        // Generated bindings can accept semver-compatible names. Require the
        // same exact world as the independently translated browser artifact.
        ensure!(
            component
                .component_type()
                .exports(&engine)
                .map(|(name, _)| name)
                .eq([INTERFACE]),
            "workspace Component must export only {INTERFACE}"
        );
        // Resolve the required preview entry before instantiation. Loading
        // typed functions in the fresh store also checks their signatures.
        let prepared =
            bindings::WorkspaceEnginePre::new(Linker::new(&engine).instantiate_pre(&component)?)?;
        Ok(Self { prepared, sha256 })
    }

    /// Exact digest of the admitted binary.
    pub fn sha256(&self) -> &str {
        &self.sha256
    }

    /// Return the guest's decision without executing any task. ABI errors,
    /// traps and budget violations during execution fail the call. Every path
    /// drops the instance and its store before returning to the caller.
    pub fn preview(&self, query: &Request) -> Result<Reply> {
        if let Err(reason) = query.validate_size() {
            return Ok(Reply::Refused(reason));
        }
        let mut store = preview_store(self.prepared.engine())?;
        let instance = self.prepared.instantiate(&mut store)?;
        let request = wit::Request {
            selection: query.selection.clone(),
            revision: query.revision.clone(),
            catalog: query.catalog.clone(),
            catalog_revision: query.catalog_revision.clone(),
            task: query.task.clone(),
            profiles: query.profiles.clone(),
            graph: query.graph.clone(),
            graph_revision: query.graph_revision.clone(),
        };
        lift_reply(
            instance
                .loopkit_workspace_engine_preview_api()
                .call_preview(&mut store, &request)?,
        )
    }
}

fn preview_store(engine: &Engine) -> Result<Store<StoreLimits>> {
    let limits = StoreLimitsBuilder::new()
        .memory_size(64 * 1024 * 1024)
        .memories(1)
        .instances(16)
        .tables(8)
        .table_elements(8192)
        .build();
    let mut store = Store::new(engine, limits);
    store.limiter(|limits| limits);
    store.set_fuel(250_000_000)?;
    // Bound canonical ABI allocations before lifting. Check the actual aggregate
    // payload separately, including all strings even if guest buffers overlap.
    store.set_hostcall_fuel(2 * MAX_RECEIPT);
    Ok(store)
}

fn lift_reply(reply: wit::Reply) -> Result<Reply> {
    Ok(match reply {
        wit::Reply::Planned(receipt) => {
            let wit::Receipt {
                plan,
                view,
                inputs,
                fingerprint,
            } = receipt;
            ensure!(
                plan.len() + view.len() + inputs.len() + fingerprint.len() <= MAX_RECEIPT,
                "workspace preview receipt exceeds byte limit"
            );
            Reply::Planned(Receipt {
                plan,
                view,
                inputs,
                fingerprint,
            })
        }
        wit::Reply::Refused(reason) => Reply::Refused(match reason {
            wit::Refusal::InvalidInput => Refusal::InvalidInput,
            wit::Refusal::StaleRevision => Refusal::StaleRevision,
            wit::Refusal::InvalidCatalog => Refusal::InvalidCatalog,
            wit::Refusal::MissingTask => Refusal::MissingTask,
            wit::Refusal::WrongProvider => Refusal::WrongProvider,
            wit::Refusal::MissingCapability => Refusal::MissingCapability,
            wit::Refusal::InvalidGraph => Refusal::InvalidGraph,
            wit::Refusal::Cycle => Refusal::Cycle,
            wit::Refusal::IncompleteSelection => Refusal::IncompleteSelection,
            wit::Refusal::Limit => Refusal::Limit,
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compile(source: &str) -> Result<WorkspaceEngine> {
        let bytes = wat::parse_str(source)?;
        WorkspaceEngine::compile_verified(&bytes, &bytes_digest(&bytes))
    }

    #[test]
    fn checks_size_and_pin_before_compilation() {
        let bytes = b"(component)";
        let error = WorkspaceEngine::compile_verified(bytes, &bytes_digest(b"other"))
            .err()
            .unwrap();
        assert!(error.to_string().contains("digest mismatch"));
        assert!(WorkspaceEngine::compile_verified(bytes, &bytes_digest(bytes)).is_err());
        let error = WorkspaceEngine::compile_verified(&vec![0; MAX_COMPONENT + 1], "")
            .err()
            .unwrap();
        assert!(error.to_string().contains("exceeds 8 MiB"));
    }

    #[test]
    fn denies_even_unused_imports() {
        let error = compile(r#"(component (import "clock" (func)))"#)
            .err()
            .unwrap();
        assert!(error.to_string().contains("must be import-free"));
    }

    #[test]
    fn rejects_missing_or_skewed_preview_interface() {
        assert!(compile("(component)").is_err());
        let skew = r#"(component (instance $i) (export "loopkit:workspace-engine/preview-api@0.1.1" (instance $i)))"#;
        assert!(compile(skew).err().unwrap().to_string().contains(INTERFACE));
        assert!(compile(&skew.replace("0.1.1", "0.1.0")).is_err());
    }

    #[test]
    fn constrains_start_functions_and_initial_memory() -> Result<()> {
        let engine = metered_engine()?;
        for body in ["(memory 1025)", "(func $spin (loop br 0)) (start $spin)"] {
            let component = Component::new(
                &engine,
                format!("(component (core module $m {body}) (core instance (instantiate $m)))"),
            )?;
            let mut store = preview_store(&engine)?;
            // Shorten the loop case without changing Wasmtime's metering mode.
            assert!(store.get_fuel()? > 0);
            store.set_fuel(10_000)?;
            let linker = Linker::new(&engine);
            assert!(linker.instantiate(&mut store, &component).is_err());
        }
        Ok(())
    }

    #[test]
    fn receipt_limit_counts_all_fields_in_bytes() {
        let reply = |fingerprint: &str| {
            wit::Reply::Planned(wit::Receipt {
                plan: "p".repeat(MAX_RECEIPT - 4),
                view: "v".into(),
                inputs: "i".into(),
                fingerprint: fingerprint.into(),
            })
        };
        assert!(lift_reply(reply("é")).is_ok());
        assert!(lift_reply(reply("é!")).is_err());
    }
}
