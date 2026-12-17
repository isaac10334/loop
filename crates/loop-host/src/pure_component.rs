//! Sandboxed, import-free `invoke-v1` Wasm Component execution.
//!
//! Centralizes Wasmtime engine, ABI verification, fuel, and memory-limit
//! hardening inside `loop-host` so `loop-cli` does not duplicate Wasmtime setup.

use anyhow::{Result, bail, ensure};
use wasmtime::component::{
    Component, Linker,
    types::{ComponentItem, Type},
};
use wasmtime::{Config, Engine, Store, StoreLimitsBuilder};

/// Exported function name required by the import-free CLI Component profile.
pub const INVOKE_V1_EXPORT: &str = "invoke-v1";

/// Maximum input and output byte size for one `invoke-v1` call.
pub const INVOKE_V1_MAX_IO: usize = 16 * 1024;

/// A compiled, ABI-verified import-free `invoke-v1` Wasm Component.
pub struct PureComponent {
    engine: Engine,
    component: Component,
}

fn byte_list(ty: Type) -> bool {
    matches!(ty, Type::List(list) if matches!(list.ty(), Type::U8))
}

fn validate_abi(engine: &Engine, component: &Component) -> Result<()> {
    let ty = component.component_type();
    ensure!(
        ty.imports(engine).next().is_none(),
        "E_PLUGIN_IMPORTS: CLI Components must not declare any imports"
    );
    let mut exports = ty.exports(engine);
    let Some((name, export)) = exports.next() else {
        bail!("E_PLUGIN_ABI: missing {INVOKE_V1_EXPORT}");
    };
    ensure!(
        name == INVOKE_V1_EXPORT && exports.next().is_none(),
        "E_PLUGIN_ABI: expected only the {INVOKE_V1_EXPORT} export"
    );
    let ComponentItem::ComponentFunc(func) = export.ty else {
        bail!("E_PLUGIN_ABI: {INVOKE_V1_EXPORT} must be a function");
    };
    ensure!(
        func.params().len() == 1
            && func.params().all(|(_, ty)| byte_list(ty))
            && func.results().len() == 1
            && func.results().all(byte_list),
        "E_PLUGIN_ABI: {INVOKE_V1_EXPORT} must take and return list<u8>"
    );
    Ok(())
}

impl PureComponent {
    /// Compile binary Component bytes and verify that the component declares
    /// zero imports and exports only `invoke-v1(list<u8>) -> list<u8>`.
    pub fn compile(bytes: &[u8]) -> Result<Self> {
        let mut config = Config::new();
        config
            .consume_fuel(true)
            .wasm_component_model_async(false)
            .cranelift_opt_level(wasmtime::OptLevel::None);
        let engine = Engine::new(&config)?;
        // Do not accept textual WAT or serialized native Wasmtime artifacts here.
        let component = wasmtime::error::Context::context(
            Component::from_binary(&engine, bytes),
            "E_PLUGIN_COMPONENT: expected a valid binary Component",
        )?;
        validate_abi(&engine, &component)?;
        Ok(Self { engine, component })
    }

    /// Invoke `invoke-v1` in a fresh, fuel- and memory-bounded store with zero
    /// WASI or host imports.
    pub fn invoke(&self, input: &[u8]) -> Result<Vec<u8>> {
        self.invoke_metered(input, 5_000_000)?.0
    }

    /// Apply a caller's lower fuel ceiling. Include instantiation in the measured
    /// cost even on a guest trap; outer errors mean no measurement was available.
    pub fn invoke_metered(&self, input: &[u8], limit: u64) -> Result<(Result<Vec<u8>>, u64)> {
        ensure!(
            input.len() <= INVOKE_V1_MAX_IO,
            "E_PLUGIN_INPUT: input exceeds {INVOKE_V1_MAX_IO} bytes"
        );
        let limits = StoreLimitsBuilder::new()
            .memory_size(16 * 1024 * 1024)
            .memories(2)
            .instances(8)
            .tables(4)
            .table_elements(4096)
            .build();
        let mut store = Store::new(&self.engine, limits);
        store.limiter(|state| state);
        let budget = limit.min(5_000_000);
        store.set_fuel(budget)?;
        store.set_hostcall_fuel(128 * 1024);
        let result = (|| {
            let instance = Linker::new(&self.engine).instantiate(&mut store, &self.component)?;
            // Lift into an owned buffer before the Component's post-return can change its memory.
            let func =
                instance.get_typed_func::<(&[u8],), (Vec<u8>,)>(&mut store, INVOKE_V1_EXPORT)?;
            let (output,) = func.call(&mut store, (input,))?;
            ensure!(
                output.len() <= INVOKE_V1_MAX_IO,
                "output exceeds {INVOKE_V1_MAX_IO} bytes"
            );
            Ok(output)
        })();
        Ok((result, budget - store.get_fuel()?))
    }
}
